/**
 * A client compiled against the packed SDK and the schema `baseveo gen types` wrote for the
 * e2e stack (.github/e2e/run.sh). It checks that numeric and bigint values keep every digit
 * through REST, RPC and Realtime, with and without the generated schema, that an integer
 * column stays a number, and that a typed call refuses an integer beyond 2^53.
 */
import { randomUUID } from 'node:crypto';
import { deepStrictEqual, strictEqual } from 'node:assert/strict';

import { createClient, type Change, type OpenSocket } from '@baseveo/baseveo-js';

import { doubleAmountFunction, paymentsRow, type PaymentsRow } from './database.js';

/** Node's WebSocket takes handshake headers in a second argument the DOM types do not declare. */
type WebSocketWithHeaders = new (
  url: string,
  init: { headers: Record<string, string> },
) => WebSocket;

const openNodeSocket: OpenSocket = (url, handlers, headers) => {
  const NodeWebSocket = WebSocket as unknown as WebSocketWithHeaders;
  const socket = new NodeWebSocket(url, { headers });
  socket.addEventListener('open', () => {
    handlers.open();
  });
  socket.addEventListener('message', (event: MessageEvent<unknown>) => {
    if (typeof event.data === 'string') {
      handlers.message(event.data);
    }
  });
  socket.addEventListener('close', () => {
    handlers.close();
  });
  return {
    send: (data) => {
      socket.send(data);
    },
    close: () => {
      socket.close();
    },
  };
};

function requiredVariable(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`${name} must be set`);
  }
  return value;
}

/** Waits until check passes, retrying for up to ten seconds. */
async function eventually(check: () => void): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      check();
      return;
    } catch (error) {
      if (Date.now() > deadline) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

// The types are checked at compile time: generated numeric and bigint fields are strings.
const rows = [
  { id: '-9223372036854775808', amount: '19.90', quantity: 3, splits: ['1.50', '18.40'] },
  { id: '9223372036854775807', amount: null, quantity: 4, splits: null },
] satisfies Omit<PaymentsRow, 'owner'>[];

const client = createClient({
  url: requiredVariable('BASEVEO_URL'),
  apiKey: requiredVariable('BASEVEO_ANON_KEY'),
  openSocket: openNodeSocket,
});
const signUp = await client.auth.signUp({
  email: `${randomUUID()}@e2e.test`,
  password: 'correct horse battery',
});
strictEqual(signUp.error, null);

const typedChanges: Change<PaymentsRow>[] = [];
const untypedChanges: Change<Record<string, unknown>>[] = [];
const statuses: string[] = [];
const onStatus = ({ status }: { status: string }): void => {
  statuses.push(status);
};
client.realtime.subscribe(
  { table: 'payments', event: 'INSERT' },
  { onChange: (change) => typedChanges.push(change), onStatus },
  paymentsRow,
);
client.realtime.subscribe(
  { table: 'payments', event: 'INSERT' },
  { onChange: (change) => untypedChanges.push(change), onStatus },
);
await eventually(() => {
  deepStrictEqual(statuses, ['subscribed', 'subscribed']);
});

for (const row of rows) {
  strictEqual((await client.from('payments', paymentsRow).insert(row)).error, null);
}

/** The fields of rows, without the owner, which the database sets. */
function withoutOwner(row: Readonly<Record<string, unknown>> | null | undefined): unknown {
  return { id: row?.id, amount: row?.amount, quantity: row?.quantity, splits: row?.splits };
}

// The generated schema wants every column, so a typed read selects them all.
const typed = await client.from('payments', paymentsRow).select().order('id');
const untyped = await client.from('payments').select('id,amount,quantity,splits').order('id');
strictEqual(typed.error, null);
deepStrictEqual(typed.data?.map(withoutOwner), rows);
deepStrictEqual(untyped, { data: rows, error: null, count: null });
const amount: string | null | undefined = typed.data?.[0]?.amount;
strictEqual(amount, '19.90');

const largest = await client
  .from('payments', paymentsRow)
  .select()
  .eq('id', '9223372036854775807')
  .single();
strictEqual(largest.error, null);
deepStrictEqual(withoutOwner(largest.data), rows[1]);

const doubled = await client.rpc(doubleAmountFunction, { amount: '19.90' });
const total: string | null | undefined = doubled.data;
strictEqual(total, '39.80');

const refused = await client
  .from('payments', paymentsRow)
  .select()
  .eq('id', Number.MAX_SAFE_INTEGER + 2);
strictEqual(refused.error?.code, 'unsafe_integer');

await eventually(() => {
  strictEqual(typedChanges.length, rows.length);
  strictEqual(untypedChanges.length, rows.length);
});
for (const changes of [typedChanges, untypedChanges]) {
  deepStrictEqual(
    changes.map(({ record }) => withoutOwner(record)),
    rows,
  );
}

client.realtime.disconnect();
console.log('exact numbers kept through REST, RPC and Realtime, with and without the schema');
