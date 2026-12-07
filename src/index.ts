/**
 * Baseveo client SDK.
 * @module
 */
export { createClient, type BaseveoClient, type ClientOptions } from './client.js';
export {
  AuthClient,
  type AuthEvent,
  type AuthListener,
  type Credentials,
  type Session,
  type SessionStorage,
  type User,
} from './auth.js';
export {
  QueryBuilder,
  type ComparisonOperator,
  type FilterValue,
  type IsValue,
  type RowInput,
} from './rest.js';
export { type FunctionArguments, type FunctionDefinition } from './rpc.js';
export {
  BucketClient,
  StorageClient,
  type Bucket,
  type FileBody,
  type ListOptions,
  type StoredObject,
  type UploadOptions,
} from './storage.js';
export {
  RealtimeClient,
  type Change,
  type OpenSocket,
  type RealtimeEvent,
  type SubscribeOptions,
  type Subscription,
  type SubscriptionCallbacks,
  type SubscriptionStatus,
} from './realtime.js';
export { BaseveoError, type ErrorDetails, type Fetch, type Result } from './http.js';
