/**
 * Public surface of the A2A v1.0 client.
 *
 * @module infrastructure/a2a
 */

export {
  A2A_PROTOCOL_VERSION,
  A2A_OPERATIONS,
  A2A_TASK_STATES,
  A2A_TERMINAL_STATES,
  A2A_INTERRUPTED_STATES,
  A2A_ACTIVE_STATES,
  A2A_ERROR_CODES,
  isTerminalTaskState,
  normaliseTaskState,
  isRetryableRefusal,
  shouldDowngradeTo03,
  resolveWireMethod,
  type A2AOperation,
  type A2ATaskState,
} from "./methods.js";

export {
  canonicalizeJcs,
  base64url,
  loadActorKey,
  signCardJws,
  verifyCardJws,
  buildEnvelopeCanonicalBytes,
  signA2AEnvelope,
  verifyA2AEnvelope,
  type A2AEnvelope,
  type Ed25519Key,
  type SigningProfile,
} from "./signing.js";

export {
  DEFAULT_OTLP_ENDPOINT,
  resolveOtlpEndpoint,
  buildOtlpPayload,
  exportSpan,
  a2aSpanAttributes,
  newTraceId,
  newSpanId,
  type OTelSpan,
  type ExportResult,
} from "./telemetry.js";

export {
  A2AClient,
  resolveGatewayUrl,
  sendWithFallback,
  type A2AClientOptions,
  type A2AReceipt,
} from "./client.js";
