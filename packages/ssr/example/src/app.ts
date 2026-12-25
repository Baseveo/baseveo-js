/**
 * A small server-rendered application, without a framework: accounts, a list of rows, an OAuth
 * sign-in, email links and the tokens of realtime. `handle` answers a standard `Request`.
 * @module
 */
import {
  applicationPath,
  createBaseveoServer,
  headerCookies,
  privateHeaders,
  type BaseveoServerOptions,
  type RequestClient,
} from '@baseveo/ssr';

/** The application's answer to a request, from a visitor at `clientIp`. */
export type Handle = (request: Request, clientIp?: string) => Promise<Response>;

interface Visit {
  request: Request;
  url: URL;
  baseveo: RequestClient;
  /** Headers of the response, where the cookies are written. */
  headers: Headers;
}

const emailLinkTypes = ['signup', 'recovery', 'magiclink', 'email_change', 'invite'] as const;

/** Creates the application. `origin` is its own public address. */
export function createApplication(options: BaseveoServerOptions, origin: string): Handle {
  // Once for all visitors: it holds settings only.
  const server = createBaseveoServer(options);

  const routes: Record<string, (visit: Visit) => Promise<Response>> = {
    'GET /': showTodos,
    'POST /todos': addTodo,
    'POST /sign-up': async (visit) => {
      const form = await visit.request.formData();
      const { data, error } = await visit.baseveo.auth.signUp(credentials(form));
      if (error !== null) {
        return problem(visit, error);
      }
      return data === null
        ? page(visit, '<p>Open the link that we sent you.</p>')
        : redirect(visit, '/');
    },
    'POST /sign-in': async (visit) => {
      const form = await visit.request.formData();
      const { error } = await visit.baseveo.auth.signInWithPassword(credentials(form));
      return error === null
        ? redirect(visit, applicationPath(form.get('next')))
        : problem(visit, error);
    },
    'POST /sign-out': async (visit) => {
      const { error } = await visit.baseveo.auth.signOut();
      return error === null ? redirect(visit, '/') : problem(visit, error);
    },
    'POST /password': async (visit) => {
      const form = await visit.request.formData();
      const { error } = await visit.baseveo.auth.updateUser({
        password: text(form, 'password'),
        currentPassword: text(form, 'current_password'),
      });
      return error === null ? redirect(visit, '/') : problem(visit, error);
    },
    'POST /auth/github': async (visit) => {
      const { data, error } = await visit.baseveo.auth.signInWithOAuth({
        provider: 'github',
        redirectTo: `${origin}/auth/callback`,
        returnTo: '/',
      });
      return error === null ? redirect(visit, data.url) : problem(visit, error);
    },
    'GET /auth/callback': async (visit) => {
      const { data, error } = await visit.baseveo.auth.finishOAuth(visit.url.searchParams);
      return error === null ? redirect(visit, data.returnTo) : problem(visit, error);
    },
    // The page an email's link opens. It only shows a button: mail scanners open links too.
    'GET /auth/confirm': (visit) =>
      Promise.resolve(
        page(
          visit,
          `<form method="post">
             <input type="hidden" name="type" value="${escapeHTML(visit.url.searchParams.get('type') ?? '')}">
             <input type="hidden" name="token" value="${escapeHTML(visit.url.searchParams.get('token') ?? '')}">
             <button>Continue</button>
           </form>`,
        ),
      ),
    'POST /auth/confirm': async (visit) => {
      const form = await visit.request.formData();
      const type = emailLinkTypes.find((known) => known === form.get('type'));
      if (type === undefined) {
        return page(visit, '<p>This link is not complete.</p>', 400);
      }
      const { error } = await visit.baseveo.auth.verifyOtp({ type, token: text(form, 'token') });
      return error === null ? redirect(visit, '/') : problem(visit, error);
    },
    'POST /realtime-token': (visit) => visit.baseveo.realtimeTokenResponse(),
  };

  return async (request, clientIp) => {
    const url = new URL(request.url);
    const headers = new Headers(privateHeaders);
    // One client per request: it is this visitor's.
    const baseveo = server.client({
      request,
      cookies: headerCookies(request.headers, headers),
      clientIp,
    });
    const visit = { request, url, baseveo, headers };
    const route = routes[`${request.method} ${url.pathname}`];
    return route === undefined ? page(visit, '<p>Not found.</p>', 404) : route(visit);
  };
}

async function showTodos(visit: Visit): Promise<Response> {
  const user = await visit.baseveo.auth.getUser();
  if (user.error !== null && user.error.code !== 'invalid_session') {
    // Not known for now: never shown as signed out, and the cookie stays.
    return problem(visit, user.error);
  }
  if (user.data === null) {
    return page(
      visit,
      `<form method="post" action="/sign-in">
         <input name="email" type="email"><input name="password" type="password">
         <button>Sign in</button><button formaction="/sign-up">Sign up</button>
       </form>`,
    );
  }
  const todos = await visit.baseveo.from('todos').select('title').order('id');
  if (todos.error !== null) {
    return problem(visit, todos.error);
  }
  const items = todos.data.map(({ title }) => `<li>${escapeHTML(String(title))}</li>`).join('');
  return page(
    visit,
    `<p>${escapeHTML(user.data.email ?? 'guest')}</p><ul>${items}</ul>
     <form method="post" action="/todos"><input name="title"><button>Add</button></form>
     <form method="post" action="/sign-out"><button>Sign out</button></form>`,
  );
}

async function addTodo(visit: Visit): Promise<Response> {
  const form = await visit.request.formData();
  const { error } = await visit.baseveo.from('todos').insert({ title: text(form, 'title') });
  return error === null ? redirect(visit, '/') : problem(visit, error);
}

function credentials(form: FormData): { email: string; password: string } {
  return { email: text(form, 'email'), password: text(form, 'password') };
}

function text(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === 'string' ? value : '';
}

function redirect(visit: Visit, location: string): Response {
  visit.headers.set('Location', location);
  return new Response(null, { status: 303, headers: visit.headers });
}

function problem(visit: Visit, error: { status: number; code: string }): Response {
  const status = error.status === 0 ? 503 : error.status;
  return page(visit, `<p>Error: ${escapeHTML(error.code)}</p>`, status);
}

function page(visit: Visit, body: string, status = 200): Response {
  visit.headers.set('Content-Type', 'text/html; charset=utf-8');
  return new Response(`<!doctype html><title>Todos</title>${body}`, {
    status,
    headers: visit.headers,
  });
}

function escapeHTML(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
