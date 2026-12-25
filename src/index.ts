/**
 * Baseveo client SDK.
 * @module
 */
export {
  createClient,
  type BaseveoClient,
  type ClientOptions,
  type SchemaClient,
} from './client.js';
export {
  AuthClient,
  type AuthEvent,
  type AuthListener,
  type Credentials,
  type EmailLinkType,
  type EmailRedirectOptions,
  type OAuthRedirect,
  type Session,
  type SessionStorage,
  type Settings,
  type SignInWithOAuthOptions,
  type SignInWithOtpCredentials,
  type SignOutScope,
  type SignUpCredentials,
  type UserUpdate,
  type VerifyOtpParams,
} from './auth.js';
export {
  AuthAdminClient,
  type AdminUserUpdate,
  type GeneratedLink,
  type GenerateLinkParameters,
  type ListUsersOptions,
  type UserPage,
} from './auth-admin.js';
export {
  AuthMFAClient,
  type AssuranceLevel,
  type AssuranceLevels,
  type AuthenticationMethod,
  type Challenge,
  type Enrolment,
  type FactorList,
  type RecoveryCodes,
  type RecoveryCodesStatus,
} from './auth-mfa.js';
export { type Factor, type Metadata, type User } from './auth-user.js';
export {
  FilterBuilder,
  QueryBuilder,
  escapeLike,
  type ComparisonOperator,
  type ContainerValue,
  type CountMode,
  type FilterValue,
  type IsValue,
  type QueryResult,
  type RowInput,
  type TextSearchOptions,
  type TextSearchType,
} from './rest.js';
export {
  type CallOptions,
  type FunctionArguments,
  type FunctionDefinition,
  type ResultRow,
} from './rpc.js';
export {
  BucketClient,
  StorageClient,
  type Bucket,
  type BucketOptions,
  type FileBody,
  type FileOptions,
  type FilePage,
  type FileSort,
  type ListOptions,
  type ListPageOptions,
  type SignedUpload,
  type SignedUrlEntry,
  type StoredObject,
  type TransferOptions,
  type UploadOptions,
} from './storage.js';
export {
  FunctionsClient,
  type EnqueueOptions,
  type FunctionBody,
  type FunctionExecution,
  type InvokeOptions,
  type QueuedCall,
} from './functions.js';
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
export { type RealtimeToken } from './realtime-token.js';
export {
  RealtimeChannel,
  type BroadcastMessage,
  type ChannelOptions,
  type ChannelStatus,
  type Payload,
  type PresenceChange,
  type PresenceEntry,
  type PresenceState,
} from './realtime-channel.js';
export {
  BaseveoError,
  FunctionError,
  type ErrorDetails,
  type Fetch,
  type RequestOptions,
  type Result,
} from './http.js';
