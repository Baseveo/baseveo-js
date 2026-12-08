/**
 * PKCE (RFC 7636) for the OAuth sign-in: the secret verifier the browser keeps, and the S256
 * challenge sent to the server in its place.
 * @module
 */

/** A verifier and the challenge derived from it. */
export interface CodeChallenge {
  /** 43 base64url characters drawn from 32 random bytes: the shortest length RFC 7636 allows. */
  verifier: string;
  /** The SHA-256 of the verifier, in base64url without `=`. */
  challenge: string;
}

/**
 * Draws a verifier and computes its challenge. Returns `undefined` where Web Crypto's `subtle`
 * is missing, which browsers do on pages that are neither https nor localhost.
 */
export async function createCodeChallenge(): Promise<CodeChallenge | undefined> {
  // The DOM types claim crypto.subtle always exists, which is not true outside secure contexts.
  const subtle: SubtleCrypto | undefined = (globalThis.crypto as { subtle?: SubtleCrypto }).subtle;
  if (subtle === undefined) {
    return undefined;
  }
  const verifier = base64Url(globalThis.crypto.getRandomValues(new Uint8Array(32)));
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return { verifier, challenge: base64Url(new Uint8Array(digest)) };
}

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
}
