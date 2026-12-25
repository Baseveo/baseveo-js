/**
 * Baseveo sessions for server-rendered applications.
 * @module
 */
import { refuseBrowsers } from './runtime.js';

refuseBrowsers();

export {
  BaseveoServer,
  createBaseveoServer,
  privateHeaders,
  type BaseveoServerOptions,
  type RequestClient,
  type RequestContext,
} from './server.js';
export { ServerAuthClient, type CurrentSession, type OAuthOptions } from './auth.js';
export { ServerMFAClient } from './mfa.js';
export { headerCookies, type CookieAttributes, type Cookies } from './cookies.js';
export { applicationPath, type IncomingRequest } from './origins.js';
