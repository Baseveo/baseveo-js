import { describe, expect, it } from 'vitest';

import { applicationPath } from './origins.js';

describe('applicationPath', () => {
  it.each(['/', '/account', '/search?q=a%20b#top', '/a//b'])('keeps %s', (path) => {
    expect(applicationPath(path)).toBe(path);
  });

  it.each([
    'https://evil.test',
    '//evil.test',
    '/\\evil.test',
    '/\t/evil.test',
    '/.//evil.test',
    '/a/..//evil.test',
    'account',
    'javascript:alert(1)',
    '',
    `/${'a'.repeat(2_000)}`,
    `/${'é'.repeat(1_000)}`,
    null,
    undefined,
    ['/account'],
  ])('replaces %j by the fallback', (value) => {
    expect(applicationPath(value, '/home')).toBe('/home');
  });
});
