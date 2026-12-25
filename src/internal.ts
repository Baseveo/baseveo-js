/**
 * What `@baseveo/ssr` shares with this package. **Not a public API**: it can change in any
 * version, which is why `@baseveo/ssr` depends on the exact version it was released with.
 * @module
 */
export { AuthMFAClient, authenticationMethodSchema, type SessionAccess } from './auth-mfa.js';
export { createCodeChallenge } from './auth-pkce.js';
export { userSchema } from './auth-user.js';
export { failure, parseWith, success, Transport, type Request } from './http.js';
export { realtimeTokenSchema } from './realtime-token.js';
