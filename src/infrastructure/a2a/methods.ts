/**
 * A2A v1.0 method + state grammar.
 *
 * A2A v1.0 speaks PascalCase operation names over JSON-RPC. The AAA gateway
 * (127.0.0.1:3001) ALSO tolerates the legacy 0.3 slash verbs — one dispatcher,
 * two grammars (live-probed 2026-11-29: `GetTask` and `tasks/get` both reach
 * the same handler and both answer -32001 TASK_NOT_FOUND).
 *
 * This module is the SINGLE place where those two grammars are named, so no
 * second client invents its own alias table. It is pure data: no I/O, no deps.
 *
 * @module infrastructure/a2a/methods
 */

/** Protocol version this client speaks. The card decides; we send 1.0. */
export const A2A_PROTOCOL_VERSION = "1.0";

/** The 1.0 operations (11) + their tolerated 0.3 slash equivalents. */
export interface A2AOperation {
  /** Canonical A2A v1.0 JSON-RPC method name. */
  readonly v1: string;
  /** Legacy 0.3 slash verb the gateway still routes. */
  readonly v03: string;
  /** HTTP+JSON shape from the 1.0 spec (informational — we speak JSON-RPC). */
  readonly httpJson: string;
}

export const A2A_OPERATIONS: Readonly<Record<string, A2AOperation>> = Object.freeze({
  SendMessage: {
    v1: "SendMessage",
    v03: "message/send",
    httpJson: "POST /message:send",
  },
  SendStreamingMessage: {
    v1: "SendStreamingMessage",
    v03: "tasks/sendSubscribe",
    httpJson: "POST /message:stream",
  },
  GetTask: {
    v1: "GetTask",
    v03: "tasks/get",
    httpJson: "GET /tasks/{id}",
  },
  ListTasks: {
    v1: "ListTasks",
    v03: "tasks/list",
    httpJson: "GET /tasks",
  },
  CancelTask: {
    v1: "CancelTask",
    v03: "tasks/cancel",
    httpJson: "POST /tasks/{id}:cancel",
  },
  SubscribeToTask: {
    v1: "SubscribeToTask",
    v03: "tasks/subscribe",
    httpJson: "POST /tasks/{id}:subscribe",
  },
  CreateTaskPushNotificationConfig: {
    v1: "CreateTaskPushNotificationConfig",
    v03: "tasks/pushNotificationConfig/set",
    httpJson: "POST /tasks/{task_id}/pushNotificationConfigs",
  },
  GetTaskPushNotificationConfig: {
    v1: "GetTaskPushNotificationConfig",
    v03: "tasks/pushNotificationConfig/get",
    httpJson: "GET /tasks/{task_id}/pushNotificationConfigs/{config_id}",
  },
  ListTaskPushNotificationConfigs: {
    v1: "ListTaskPushNotificationConfigs",
    v03: "tasks/pushNotificationConfig/list",
    httpJson: "GET /tasks/{task_id}/pushNotificationConfigs",
  },
  DeleteTaskPushNotificationConfig: {
    v1: "DeleteTaskPushNotificationConfig",
    v03: "tasks/pushNotificationConfig/delete",
    httpJson: "DELETE /tasks/{task_id}/pushNotificationConfigs/{config_id}",
  },
  GetExtendedAgentCard: {
    v1: "GetExtendedAgentCard",
    v03: "agent/getCard",
    httpJson: "GET /extendedAgentCard",
  },
});

/** The nine 1.0 task states. */
export const A2A_TASK_STATES = Object.freeze([
  "TASK_STATE_UNSPECIFIED",
  "TASK_STATE_SUBMITTED",
  "TASK_STATE_WORKING",
  "TASK_STATE_INPUT_REQUIRED",
  "TASK_STATE_AUTH_REQUIRED",
  "TASK_STATE_COMPLETED",
  "TASK_STATE_CANCELED",
  "TASK_STATE_FAILED",
  "TASK_STATE_REJECTED",
] as const);

export type A2ATaskState = (typeof A2A_TASK_STATES)[number];

/** Terminal states — every poll loop must stop on all four. */
export const A2A_TERMINAL_STATES: ReadonlySet<string> = new Set([
  "TASK_STATE_COMPLETED",
  "TASK_STATE_CANCELED",
  "TASK_STATE_FAILED",
  "TASK_STATE_REJECTED",
]);

/** Interrupted states — answered outside the A2A reply channel. */
export const A2A_INTERRUPTED_STATES: ReadonlySet<string> = new Set([
  "TASK_STATE_INPUT_REQUIRED",
  "TASK_STATE_AUTH_REQUIRED",
]);

/** Active states — the task is still moving. */
export const A2A_ACTIVE_STATES: ReadonlySet<string> = new Set([
  "TASK_STATE_SUBMITTED",
  "TASK_STATE_WORKING",
]);

export function isTerminalTaskState(state: string): boolean {
  return A2A_TERMINAL_STATES.has(state);
}

/**
 * Map a wire state string (0.3 lowercase or 1.0 SCREAMING_SNAKE) to the 1.0
 * constant. The gateway has shipped both; a client must not guess.
 */
export function normaliseTaskState(state: string | null | undefined): A2ATaskState {
  if (!state) return "TASK_STATE_UNSPECIFIED";
  const raw = String(state).trim();
  if (raw.startsWith("TASK_STATE_")) return raw as A2ATaskState;
  const upper = raw.replace(/[-\s]/g, "_").toUpperCase();
  const prefixed = upper.startsWith("TASK_STATE_") ? upper : `TASK_STATE_${upper}`;
  return (A2A_TASK_STATES as readonly string[]).includes(prefixed)
    ? (prefixed as A2ATaskState)
    : "TASK_STATE_UNSPECIFIED";
}

/**
 * A2A reserved error band (-32001..-32009) plus the AAA implementation band
 * (-32010..-32016). Reason strings are authoritative; codes are co-signals.
 */
export const A2A_ERROR_CODES: Readonly<Record<number, string>> = Object.freeze({
  [-32001]: "TASK_NOT_FOUND",
  [-32002]: "NOT_CANCELABLE",
  [-32003]: "PUSH_NOT_SUPPORTED",
  [-32004]: "UNSUPPORTED_OPERATION",
  [-32005]: "CONTENT_TYPE_NOT_SUPPORTED",
  [-32006]: "INVALID_AGENT_RESPONSE",
  [-32007]: "EXTENDED_CARD_NOT_CONFIGURED",
  [-32008]: "EXTENSION_SUPPORT_REQUIRED",
  [-32009]: "VERSION_NOT_SUPPORTED",
  [-32010]: "POLICY_REFUSED",
  [-32011]: "UNAUTHORIZED",
  [-32012]: "NONCE_INVALID",
  [-32013]: "NONCE_REPLAY",
  [-32014]: "TIMESTAMP_EXPIRED",
  [-32015]: "CONSTITUTIONAL_HOLD",
  [-32016]: "CONSTITUTIONAL_VOID",
});

/** Errors worth one retry (transport / 5xx only). */
const RETRYABLE_REASONS = new Set(["INTERNAL_ERROR", "UNAVAILABLE", "TIMEOUT"]);

/**
 * Decide whether a refusal may be retried.
 *
 * Rule (live-probed 2026-11-27, fixed): branch on the REASON, not the code.
 * A refused payload was REFUSED, not lost — resending it unchanged is a lie.
 */
export function isRetryableRefusal(code: number | null, reason: string | null): boolean {
  if (code === null) return true; // no JSON-RPC error member → transport level
  if (code === -32009) return false; // version not supported: the peer will not learn
  if (reason && RETRYABLE_REASONS.has(reason)) return true;
  return false;
}

/**
 * Should we fall back from the 1.0 grammar to the 0.3 slash verb?
 *
 * Only for errors that mean "this peer does not know that verb" — a missing
 * method (-32601) or an unsupported version (-32009). Never for a governance
 * refusal: those are deterministic and resending is wrong.
 */
export function shouldDowngradeTo03(code: number | null, reason: string | null): boolean {
  if (code === -32601) return true;
  if (code === -32009) return true;
  if (reason === "METHOD_NOT_FOUND") return true;
  return false;
}

/** Resolve the wire method name for an operation under a grammar preference. */
export function resolveWireMethod(
  operation: keyof typeof A2A_OPERATIONS | string,
  prefer: "1.0" | "0.3" = "1.0",
): string {
  const op = A2A_OPERATIONS[operation];
  if (!op) throw new Error(`A2A: unknown operation "${operation}"`);
  return prefer === "0.3" ? op.v03 : op.v1;
}
