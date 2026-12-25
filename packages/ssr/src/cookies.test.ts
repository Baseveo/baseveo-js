import { describe, expect, it } from 'vitest';

import { headerCookies } from './cookies.js';

describe('headerCookies', () => {
  it('reads one cookie by its exact name', () => {
    const cookies = headerCookies(new Headers({ Cookie: 'xsession=1; session=a=b; other' }));

    expect(cookies.get('session')).toBe('a=b');
    expect(cookies.get('other')).toBeUndefined();
    expect(headerCookies(new Headers()).get('session')).toBeUndefined();
  });

  it('adds a Set-Cookie header for each cookie', () => {
    const response = new Headers({ 'Set-Cookie': 'theme=dark' });
    const cookies = headerCookies(new Headers(), response);
    const attributes = { path: '/', httpOnly: true, sameSite: 'lax' } as const;

    cookies.set?.('__Host-a', 'one', { ...attributes, secure: true, maxAge: 60 });
    cookies.set?.('b', '', { ...attributes, secure: false, maxAge: 0 });

    expect(response.getSetCookie()).toEqual([
      'theme=dark',
      '__Host-a=one; Max-Age=60; Path=/; HttpOnly; SameSite=Lax; Secure',
      'b=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax',
    ]);
  });

  it('is read-only without a response', () => {
    expect(headerCookies(new Headers()).set).toBeUndefined();
  });
});
