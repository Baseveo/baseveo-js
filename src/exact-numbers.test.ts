import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createClient } from './client.js';
import { fakeFetch, type FakeAnswer } from './test-support/fake-fetch.js';

function clientWith(...answers: FakeAnswer[]) {
  const server = fakeFetch(...answers);
  const client = createClient({
    url: 'https://demo.example.test',
    apiKey: 'public-key',
    fetch: server.fetch,
  });
  return { client, server };
}

/** A row as `baseveo gen types` describes it: numeric and bigint values are strings. */
const payment = z.object({
  id: z.string(),
  amount: z.string().nullable(),
  // Postgres arrays may hold null elements.
  splits: z.array(z.string().nullable()).nullable(),
  quantity: z.number(),
  ratio: z.number().nullable(),
});

/** 2^53 + 1, which a JavaScript number cannot hold: it is already 2^53. */
const beyondSafeIntegers = Number.MAX_SAFE_INTEGER + 2;

describe('exact numbers', () => {
  it('keeps numeric and bigint strings as the service sends them, typed or not', async () => {
    const body = [
      {
        id: '-9223372036854775808',
        amount: '19.90',
        splits: ['1.50', null],
        quantity: 3,
        ratio: 0.5,
      },
      { id: '9223372036854775807', amount: null, splits: null, quantity: 4, ratio: null },
    ];
    const { client } = clientWith({ status: 200, body }, { status: 200, body });

    const typed = await client.from('payments', payment).select();
    const untyped = await client.from('payments').select();

    expect(typed.data).toEqual(body);
    expect(untyped.data).toEqual(body);
  });

  it('sends numeric and bigint strings untouched in writes and filters', async () => {
    const { client, server } = clientWith({ status: 201 });

    await client
      .from('payments', payment)
      .update({ amount: '19.90' })
      .eq('id', '9223372036854775807')
      .in('id', ['9007199254740993', '9007199254740994']);

    expect(server.sent[0]?.body).toEqual({ amount: '19.90' });
    expect(decodeURIComponent(server.sent[0]?.url.search ?? '')).toBe(
      '?id=eq.9223372036854775807&id=in.(9007199254740993,9007199254740994)',
    );
  });

  it.each([
    {
      name: 'a filter',
      call: (client: ReturnType<typeof clientWith>['client']) =>
        client.from('payments', payment).select().eq('id', beyondSafeIntegers),
    },
    {
      name: 'a list filter',
      call: (client: ReturnType<typeof clientWith>['client']) =>
        client.from('payments', payment).select().in('id', ['1', beyondSafeIntegers]),
    },
    {
      name: 'an insert',
      call: (client: ReturnType<typeof clientWith>['client']) =>
        client.from('payments', payment).insert([{ id: '1' }, { id: beyondSafeIntegers }]),
    },
    {
      name: 'an array value',
      call: (client: ReturnType<typeof clientWith>['client']) =>
        client.from('payments', payment).update({ splits: [beyondSafeIntegers] }),
    },
    {
      name: 'a typed function argument',
      call: (client: ReturnType<typeof clientWith>['client']) =>
        client.rpc(
          {
            name: 'refund',
            arguments: z.object({ id: z.string() }),
            returns: z.null(),
          },
          { id: beyondSafeIntegers as unknown as string },
        ),
    },
  ])(
    'refuses an integer beyond 2^53 for a string field in $name, sending nothing',
    async ({ call }) => {
      const { client, server } = clientWith();

      const { error } = await call(client);

      expect(error?.code).toBe('unsafe_integer');
      expect(error?.message).toContain('9007199254740992');
      expect(server.sent).toHaveLength(0);
    },
  );

  it('lets an untyped call send any number, unchanged', async () => {
    const { client, server } = clientWith({ status: 201 });

    await client.from('measures').insert({ distance: 1e21, id: beyondSafeIntegers });

    expect(server.sent[0]?.body).toEqual({ distance: 1e21, id: beyondSafeIntegers });
  });

  it('lets a typed call send safe integers and numbers to number fields', async () => {
    const { client, server } = clientWith({ status: 201 });

    await client.from('payments', payment).insert({ id: 42, quantity: 3, ratio: 1e21 });

    expect(server.sent[0]?.body).toEqual({ id: 42, quantity: 3, ratio: 1e21 });
  });
});
