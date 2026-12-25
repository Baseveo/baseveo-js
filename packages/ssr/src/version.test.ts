import { readFileSync } from 'node:fs';

import { expect, it } from 'vitest';

function versionIn(path: string): unknown {
  const manifest = JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8')) as {
    version: unknown;
  };
  return manifest.version;
}

it('has the version of the SDK, since both are released from one tag', () => {
  expect(versionIn('../package.json')).toBe(versionIn('../../../package.json'));
});
