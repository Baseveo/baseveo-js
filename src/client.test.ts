import { describe, expect, it } from 'vitest';
import { ZodError } from 'zod';

import { createClient } from './client.js';

describe('createClient', () => {
  it('drops the trailing slash from the project URL', () => {
    const options = { url: 'https://demo.baseforge.dev/', apiKey: 'public-key' };

    const client = createClient(options);

    expect(client.url).toBe('https://demo.baseforge.dev');
  });

  it('sends the API key both as apikey and as bearer token', () => {
    const options = { url: 'https://demo.baseforge.dev', apiKey: 'public-key' };

    const client = createClient(options);

    expect(client.headers).toEqual({ apikey: 'public-key', Authorization: 'Bearer public-key' });
  });

  it('rejects a project URL that is not a URL', () => {
    const options = { url: 'not a url', apiKey: 'public-key' };

    const create = () => createClient(options);

    expect(create).toThrow(ZodError);
  });

  it('rejects an empty API key', () => {
    const options = { url: 'https://demo.baseforge.dev', apiKey: '' };

    const create = () => createClient(options);

    expect(create).toThrow(ZodError);
  });
});
