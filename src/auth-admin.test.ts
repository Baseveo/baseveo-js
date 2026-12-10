import { describe, expect, it } from 'vitest';

import { createClient } from './client.js';
import { fakeFetch, sessionBody, userBody, type FakeAnswer } from './test-support/fake-fetch.js';

function adminWith(...answers: FakeAnswer[]) {
  const server = fakeFetch(...answers);
  const client = createClient({
    url: 'https://demo.example.test',
    apiKey: 'service-key',
    fetch: server.fetch,
  });
  return { client, server };
}

describe('administering accounts', () => {
  it('lists one page of accounts filtered by address', async () => {
    const page = { users: [userBody()], total: 1 };
    const { client, server } = adminWith({ status: 200, body: page });

    const { data } = await client.auth.admin.listUsers({ page: 2, perPage: 10, email: 'alice' });

    expect(data).toEqual(page);
    expect(server.sent[0]?.url.pathname).toBe('/auth/v1/admin/users');
    expect(server.sent[0]?.url.search).toBe('?page=2&per_page=10&email=alice');
  });

  it('sends only the fields to change, under the names of the server', async () => {
    const { client, server } = adminWith({ status: 200, body: userBody() });

    await client.auth.admin.updateUserById('alice-id', {
      appMetadata: { plan: 'pro' },
      banDuration: '24h',
      emailConfirm: true,
    });

    expect(server.sent[0]?.method).toBe('PUT');
    expect(server.sent[0]?.url.pathname).toBe('/auth/v1/admin/users/alice-id');
    expect(server.sent[0]?.body).toEqual({
      app_metadata: { plan: 'pro' },
      ban_duration: '24h',
      email_confirm: true,
    });
  });

  it('asks for a soft deletion only when told to', async () => {
    const { client, server } = adminWith({ status: 204 }, { status: 204 });

    const soft = await client.auth.admin.deleteUser('alice-id', { soft: true });
    const hard = await client.auth.admin.deleteUser('alice-id');

    expect(soft.error).toBeNull();
    expect(hard.error).toBeNull();
    expect(server.sent.map((request) => request.url.search)).toEqual(['?soft=true', '']);
  });

  it('generates an email change link for the new address', async () => {
    const link = {
      action_link: 'https://app.example.com/auth/callback?token=abc&type=email_change',
      email_otp: '123456',
      verification_type: 'email_change',
      user: userBody({ new_email: 'alice@new.example.com' }),
    };
    const { client, server } = adminWith({ status: 200, body: link });

    const { data } = await client.auth.admin.generateLink({
      type: 'email_change',
      email: 'alice@example.com',
      newEmail: 'alice@new.example.com',
    });

    expect(data).toEqual(link);
    expect(server.sent[0]?.body).toEqual({
      type: 'email_change',
      email: 'alice@example.com',
      new_email: 'alice@new.example.com',
    });
  });

  it('invites a user with their first metadata', async () => {
    const { client, server } = adminWith({
      status: 201,
      body: userBody({ email: 'bob@example.com' }),
    });

    const { data } = await client.auth.admin.inviteUserByEmail('bob@example.com', {
      data: { team: 'ops' },
    });

    expect(data?.email).toBe('bob@example.com');
    expect(server.sent[0]?.url.pathname).toBe('/auth/v1/invite');
    expect(server.sent[0]?.body).toEqual({ email: 'bob@example.com', data: { team: 'ops' } });
  });

  it('sends the page the invitation link opens', async () => {
    const { client, server } = adminWith({
      status: 201,
      body: userBody({ email: 'bob@example.com' }),
    });

    await client.auth.admin.inviteUserByEmail('bob@example.com', {
      redirectTo: 'https://app.example/join',
    });

    expect(server.sent[0]?.body).toEqual({
      email: 'bob@example.com',
      redirect_to: 'https://app.example/join',
    });
  });

  it('sends the page a generated link opens', async () => {
    const { client, server } = adminWith({
      status: 200,
      body: {
        action_link: 'https://app.example/reset?token=abc&type=recovery',
        email_otp: '123456',
        verification_type: 'recovery',
        user: userBody(),
      },
    });

    await client.auth.admin.generateLink({
      type: 'recovery',
      email: 'alice@example.com',
      redirectTo: 'https://app.example/reset',
    });

    expect(server.sent[0]?.body).toEqual({
      type: 'recovery',
      email: 'alice@example.com',
      redirect_to: 'https://app.example/reset',
    });
  });

  it("sends the API key even when a user is signed in, since the user's role would be refused", async () => {
    const { client, server } = adminWith(
      { status: 200, body: sessionBody('alice-token', 'alice-refresh', Date.now() / 1000 + 900) },
      { status: 200, body: userBody() },
    );
    await client.auth.signInWithPassword({ email: 'alice@example.com', password: 'correct horse' });

    await client.auth.admin.getUserById('alice-id');

    expect(server.sent[1]?.headers.authorization).toBe('Bearer service-key');
  });

  it('returns the refusal of a reserved app_metadata key', async () => {
    const { client } = adminWith({
      status: 400,
      body: {
        error: 'invalid_request',
        message: 'provider and providers are kept by the service',
        reason: 'reserved_metadata_key',
      },
    });

    const { error } = await client.auth.admin.updateUserById('alice-id', {
      appMetadata: { provider: 'x' },
    });

    expect(error?.details.reason).toBe('reserved_metadata_key');
  });
});
