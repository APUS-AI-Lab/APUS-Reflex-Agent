/**
 * Shared wire protocol for the APUS Reflex Harness SDK runtime: the
 * newline-delimited JSON-RPC stdio transport plus the named request, result,
 * and notification types both wire ends speak. The runtime server plugin
 * (`@deepseek-ai/dsh-sdk-jsonrpc-server`) serves this protocol; SDK clients
 * (`@deepseek-ai/dsh-sdk-client`, the Python SDK) drive it.
 *
 * @module @deepseek-ai/dsh-sdk-protocol
 */

export { JsonRpcLineTransport, JsonRpcResponseError } from './transport.ts'
export type { JsonRpcTransportPeer } from './transport.ts'
export { SDK_REQUEST_VIEW_CAPABILITY } from './types.ts'
export type {
  HarnessSdkNotificationMap,
  HarnessSdkRequestMap,
  InitializeParams,
  InitializeResult,
  SdkDispatchRecord,
  SdkEncodedImageBlock,
  SdkPromptContentBlock,
  SdkRequestView,
  SdkRequestViewRefusal,
  SdkRunStatus,
  SdkSessionSettlement,
  SessionCancelParams,
  SessionCancelResult,
  SessionDispatchesParams,
  SessionDispatchesResult,
  SessionEventNotification,
  SessionRequestViewParams,
  SessionRequestViewResult,
  SessionStatusNotification,
  SessionPromptParams,
  SessionPromptResult,
  SessionHistoryMessage,
  SubagentFinishedNotification,
  SubagentStartedNotification,
} from './types.ts'
