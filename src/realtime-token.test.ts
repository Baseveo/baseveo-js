import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RealtimeTokenRoute } from './realtime-token.js';
import { fakeFetch, type FakeAnswer } from './test-support/fake-fetch.js';

const route = 'https://app.example.test/realtime-token';

function tokenAnswer(token: string, seconds = 300): FakeAnswer {
  return {
    status: 200,
    body: { token, expires_at: new Date(Date.now() + seconds * 1000).toISOString() },
  };
}

/** A route in use, with the renewals it asked for. */
function usedRoute(...answers: FakeAnswer[]) {
  const network = fakeFetch(...answers);
  const init: RequestInit[] = [];
  const tokens = new RealtimeTokenRoute(route, (input, options) => {
    init.push(options);
    return network.fetch(input, options);
  });
  const renew = vi.fn();
  return { tokens, sent: network.sent, init, renew, stop: tokens.onAuthStateChange(renew) };
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2027-01-01T00:00:00Z') });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('RealtimeTokenRoute', () => {
  it('asks the application with a POST that no cache or redirect can answer', async () => {
    const { tokens, sent, init } = usedRoute(tokenAnswer('first'));

    const token = await tokens.accessToken();

    expect(token).toEqual({ data: 'first', error: null });
    expect(sent[0]?.method).toBe('POST');
    expect(sent[0]?.headers).toEqual({});
    expect(init[0]).toMatchObject({
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
    });
  });

  it('gives no token for a visitor, and asks for no renewal', async () => {
    const { tokens, renew } = usedRoute({ status: 200, body: null });

    const token = await tokens.accessToken();
    await vi.advanceTimersByTimeAsync(3_600_000);

    expect(token).toEqual({ data: undefined, error: null });
    expect(renew).not.toHaveBeenCalled();
  });

  it('renews a token one minute before it expires', async () => {
    const { tokens, renew } = usedRoute(tokenAnswer('first'));
    await tokens.accessToken();

    await vi.advanceTimersByTimeAsync(239_000);
    expect(renew).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(renew).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['late', -600, 30_000],
    ['early', 3_600, 240_000],
  ])('keeps a sensible pace on a device whose clock is %s', async (_clock, seconds, delay) => {
    const { tokens, renew } = usedRoute(tokenAnswer('first', seconds));
    await tokens.accessToken();

    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(renew).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(renew).toHaveBeenCalledTimes(1);
  });

  it('asks again until the application answers, waiting longer each time', async () => {
    const { tokens, sent } = usedRoute(
      { networkError: 'offline' },
      { status: 503, body: { error: 'session_check_unavailable', message: 'later' } },
      tokenAnswer('third'),
    );

    const pending = tokens.accessToken();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sent).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(2_000);

    expect(await pending).toEqual({ data: 'third', error: null });
  });

  it('fails when the application refuses, as after a sign-out elsewhere', async () => {
    const { tokens, sent } = usedRoute({
      status: 401,
      body: { error: 'invalid_session', message: 'over', reason: 'session_revoked' },
    });

    const token = await tokens.accessToken();

    expect(token.error).toMatchObject({
      code: 'invalid_session',
      details: { reason: 'session_revoked' },
    });
    expect(sent).toHaveLength(1);
  });

  it.each([
    ['a page', { status: 200, file: '<html></html>', contentType: 'text/html' }],
    ['another object', { status: 200, body: { access_token: 'x' } }],
    ['a token without its end', { status: 200, body: { token: 'x' } }],
  ])('refuses %s in place of a token', async (_case, answer) => {
    const { tokens } = usedRoute(answer);

    expect((await tokens.accessToken()).error?.code).toBe('invalid_response');
  });

  it('shares one request between concurrent callers', async () => {
    const { tokens, sent } = usedRoute(tokenAnswer('first'));

    const answers = await Promise.all([tokens.accessToken(), tokens.accessToken()]);

    expect(answers.map(({ data }) => data)).toEqual(['first', 'first']);
    expect(sent).toHaveLength(1);
  });

  it('stops asking once unused, and starts afresh when used again', async () => {
    const { tokens, sent, stop } = usedRoute({ networkError: 'offline' }, tokenAnswer('second'));
    const abandoned = tokens.accessToken();
    await vi.advanceTimersByTimeAsync(0);

    stop();
    tokens.onAuthStateChange(vi.fn());
    const fresh = await tokens.accessToken();

    expect((await abandoned).error?.code).toBe('aborted');
    expect(fresh.data).toBe('second');
    expect(sent).toHaveLength(2);
  });
});
