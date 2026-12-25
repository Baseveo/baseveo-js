// Acts as its caller with the SDK of this checkout, which run.sh copies here.
import { createClient } from '../_shared/sdk/index.js';

export default async (request: Request): Promise<Response> => {
  const { titles } = (await request.json()) as { titles: string[] };
  if (titles.length === 0) {
    return Response.json({ error: 'no_title', message: 'give a title' }, { status: 422 });
  }
  const caller = createClient({
    url: Deno.env.get('BASEVEO_URL') ?? '',
    apiKey: Deno.env.get('BASEVEO_ANON_KEY') ?? '',
    accessToken: request.headers.get('Authorization')?.replace('Bearer ', ''),
  });
  const added = await caller.from('todos').insert(titles.map((title) => ({ title })));
  if (added.error !== null) throw added.error;
  const { data, error } = await caller.from('todos').select('owner,title');
  if (error !== null) throw error;
  return Response.json(data);
};
