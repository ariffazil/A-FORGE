/**
 * A2A v1.0 client — the pipe.
 *
 * Four parts, one lane:
 *   1. method names  → methods.ts   (1.0 PascalCase + tolerated 0.3 verbs)
 *   2. signature     → signing.ts   (card JWS-over-JCS | a2a-envelope hex)
 *   3. telemetry     → telemetry.ts (OTLP/HTTP JSON → live collector)
 *   4. port + pipe   → this file    (endpoint from the federation port map)
 *
 * Port is NOT hardcoded: it is read from AAA's a2a-port-map.json (entry
 * "A" = AAA_A2A_GATEWAY, live 3001), overridable by AAA_A2A_GATEWAY_URL.
 *
 * Credential boundary: this client loads an Ed25519 seed ONLY when it must
 * sign. Supplying `envelope` (a pre-signed envelope, minted by AAA's own
 * sanctioned signer `auth.gen_did`) or leaving `keyActor` unset means the
 * key store is never touched.
 *
 * @module infrastructure/a2a/client
 */

import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { readFileSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";

import {
  A2A_PROTOCOL_VERSION,
  A2A_ERROR_CODES,
  isRetryableRefusal,
  normaliseTaskState,
  resolveWireMethod,
  shouldDowngradeTo03,
  type A2ATaskState,
} from "./methods.js";
import {
  loadActorKey,
  signA2AEnvelope,
  type A2AEnvelope,
  type Ed25519Key,
} from "./signing.js";
import {
  a2aSpanAttributes,
  exportSpan,
  newSpanId,
  newTraceId,
  type ExportResult,
} from "./telemetry.js";

const DEFAULT_PORT_MAP = "/root/AAA/a2a-server/a2a-port-map.json";

export interface A2AClientOptions {
  /** Actor id — must be listed in the DID's actor list (e.g. "333-AGI"). */
  actorId: string;
  /** Sending DID, e.g. "did:arif:aaa". */
  did: string;
  /** Key store actor whose seed signs the envelope. Omit to send unsigned. */
  keyActor?: string;
  /**
   * A pre-signed envelope to transport verbatim. When set, this process
   * never opens a key store — signing may live in a separate, sanctioned
   * signer (AAA's `auth.gen_did`).
   */
  envelope?: A2AEnvelope;
  /** Override the gateway base URL (else read from the port map). */
  baseUrl?: string;
  /** Path to the federation port map. */
  portMapPath?: string;
  /** Preloaded key (tests inject one; production loads from the key store). */
  key?: Ed25519Key;
  /** Send telemetry spans. Default true. */
  telemetry?: boolean;
  /** OTLP endpoint override. */
  otlpEndpoint?: string;
  /** Sovereign DID recorded in request metadata. */
  sovereignDid?: string;
  /** Request timeout. */
  timeoutMs?: number;
  /**
   * Session lineage the task is bound to. The gateway refuses a create with
   * no lineage (F4 CLARITY — "no ghost task, no VAULT row"). Defaults to the
   * harness session id, else a generated one.
   */
  sessionId?: string;
}

export interface A2AReceipt {
  /** PRODUCED / SENT / DELIVERED / OBSERVED — the state actually reached. */
  state: "PRODUCED" | "SENT" | "DELIVERED" | "OBSERVED" | "REFUSED";
  operation: string;
  wireMethod: string;
  grammar: "1.0" | "0.3";
  httpStatus: number;
  jsonRpcId: number | string | null;
  taskId: string | null;
  taskState: A2ATaskState | null;
  errorCode: number | null;
  errorReason: string | null;
  errorMessage: string | null;
  retryable: boolean;
  elapsedMs: number;
  traceId: string | null;
  spanId: string | null;
  telemetry: ExportResult | null;
  /** Raw JSON-RPC body, kept so a receipt can be re-checked. */
  raw: unknown;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: Record<string, unknown> };
}

/** Read the gateway port from the federation port map (entry "A"). */
export function resolveGatewayUrl(portMapPath?: string): string {
  const explicit = process.env.AAA_A2A_GATEWAY_URL;
  if (explicit) return explicit.replace(/\/+$/, "");
  const path = portMapPath ?? process.env.AAA_A2A_PORT_MAP ?? DEFAULT_PORT_MAP;
  try {
    const map = JSON.parse(readFileSync(path, "utf8")) as {
      ports?: Record<string, { port?: number; role?: string; status?: string }>;
    };
    const gateway = map.ports?.A;
    if (!gateway?.port) throw new Error("no port");
    return `http://127.0.0.1:${gateway.port}`;
  } catch {
    // Port map unreadable → the live, documented default. Never a silent
    // wrong port: the map is the SOT and this is its own value.
    return "http://127.0.0.1:3001";
  }
}

function httpJson(
  url: string,
  body: string,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const transport = parsed.protocol === "https:" ? httpsRequest : httpRequest;
    const req = transport(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: "POST",
        headers: { ...headers, "content-length": Buffer.byteLength(body) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`timeout after ${timeoutMs}ms`));
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

/**
 * Classify one dispatch outcome from evidence, not from hope.
 *
 * A JSON-RPC error member, a thrown transport error, or a non-2xx HTTP status
 * is a REFUSED dispatch. Calling a server-side failure OBSERVED claims that
 * something was observed when nothing was.
 */
export function classifyOutcome(input: {
  hasJsonRpcError: boolean;
  httpError: string | null;
  httpStatus: number;
  taskId: string | null;
}): "REFUSED" | "DELIVERED" | "OBSERVED" {
  if (input.hasJsonRpcError || input.httpError !== null) return "REFUSED";
  if (!Number.isFinite(input.httpStatus)) return "REFUSED";
  // Any non-2xx is a non-delivery. A 3xx is not an answer: node:http does not
  // follow redirects, so the POST never reached a handler.
  if (input.httpStatus < 200 || input.httpStatus >= 300) return "REFUSED";
  return input.taskId ? "DELIVERED" : "OBSERVED";
}

export class A2AClient {
  private readonly opts: A2AClientOptions;
  private readonly baseUrl: string;
  private key: Ed25519Key | null;
  private readonly keyActor: string | null;
  private readonly sessionId: string;
  private requestCounter = 0;
  /** A supplied pre-signed envelope carries one nonce; reuse is -32013. */
  private preSignedConsumed = false;

  constructor(opts: A2AClientOptions) {
    this.opts = opts;
    this.baseUrl = (opts.baseUrl ?? resolveGatewayUrl(opts.portMapPath)).replace(/\/+$/, "");
    // A key is loaded ONLY when this process must sign. A pre-signed
    // envelope or an unsigned call never touches the key store — the
    // credential boundary stays where it belongs.
    this.key = opts.key ?? null;
    this.keyActor = opts.keyActor ?? null;
    // Lineage: the gateway hard-rejects a create with no bound session
    // (F4 CLARITY — no ghost task, no VAULT row).
    this.sessionId =
      opts.sessionId ??
      process.env.OPENCODE_SESSION_ID ??
      `a2a-${randomBytes(6).toString("hex")}`;
  }

  private nextId(): number {
    this.requestCounter += 1;
    return this.requestCounter;
  }

  /** True once a constructor-supplied pre-signed envelope has been used. */
  get preSignedEnvelopeConsumed(): boolean {
    return this.preSignedConsumed;
  }

  /**
   * Build (or adopt) the signed A2A envelope for this call.
   *
   * Returns undefined when this process must not sign and no pre-signed
   * envelope was supplied — the request then goes out unsigned, which the
   * gateway refuses on the send path with -32011. That refusal is honest;
   * a forged envelope would not be.
   */
  private envelope(
    taskType: string,
    issuedAt?: string,
    override?: A2AEnvelope,
  ): A2AEnvelope | undefined {
    if (override) return override;
    if (this.opts.envelope) {
      // A pre-signed envelope carries a nonce. Re-sending it is -32013 at the
      // gateway, and it also freezes task_type/task_id from the first call.
      // Single-use is the only honest contract for a pre-signed object.
      if (this.preSignedConsumed) {
        throw new Error(
          "A2A pre-signed envelope is single-use; supply a fresh envelope per request (nonce replay = -32013)",
        );
      }
      this.preSignedConsumed = true;
      return this.opts.envelope;
    }
    const key = this.key ?? (this.keyActor ? (this.key = loadActorKey(this.keyActor)) : null);
    if (!key) return undefined;
    const base: A2AEnvelope = {
      from_did: this.opts.did,
      to_did: "",
      task_id: "",
      task_type: taskType,
      issued_at: issuedAt ?? new Date().toISOString(),
      nonce: randomBytes(16).toString("hex"),
      actor_id: this.opts.actorId,
      session_id: this.sessionId,
    };
    return signA2AEnvelope(base, key);
  }

  private metadata(target: string): Record<string, unknown> {
    return {
      sovereign_did: this.opts.sovereignDid ?? "did:arifos:arif",
      source_agent: this.opts.actorId,
      target_agent: target,
      session_id: this.sessionId,
    };
  }

  /**
   * One call. `params` is the 1.0 params object; the envelope is attached
   * (signed here, or supplied pre-signed), the version header is set, and
   * the outcome is traced.
   */
  async call(
    operation: string,
    params: Record<string, unknown>,
    options: {
      target?: string;
      grammar?: "1.0" | "0.3";
      issuedAt?: string;
      envelope?: A2AEnvelope;
    } = {},
  ): Promise<A2AReceipt> {
    const target = options.target ?? "unknown";
    const grammar = options.grammar ?? "1.0";
    const wireMethod = resolveWireMethod(operation, grammar);
    const id = this.nextId();
    const envelope = this.envelope(operation, options.issuedAt, options.envelope);
    const metadata = this.metadata(target);

    const body = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: wireMethod,
      params: { ...params, metadata, session_id: this.sessionId, contextId: this.sessionId },
      // 1.0 wire shape: metadata and envelope are siblings of params.
      // params.metadata is repeated because the gateway's EMD gate reads the
      // source classifier from params.metadata (measured 2026-11-27).
      metadata,
      ...(envelope ? { envelope } : {}),
    });

    const traceId = newTraceId();
    const spanId = newSpanId();
    const startedAt = process.hrtime.bigint();
    const startNs = BigInt(Date.now()) * 1_000_000n;

    let status = 0;
    let raw: unknown = null;
    let httpError: string | null = null;
    try {
      const res = await httpJson(
        `${this.baseUrl}/a2a`,
        body,
        {
          "content-type": "application/json",
          "A2A-Version": A2A_PROTOCOL_VERSION,
          "x-a2a-agent-id": this.opts.actorId,
        },
        this.opts.timeoutMs ?? 15000,
      );
      status = res.status;
      try {
        raw = JSON.parse(res.body);
      } catch {
        raw = res.body;
      }
    } catch (err) {
      httpError = err instanceof Error ? err.message : String(err);
    }

    const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
    const resp = (raw ?? {}) as JsonRpcResponse;
    const err = resp.error;
    const errorCode = err?.code ?? null;
    const errorReason =
      (err?.data?.reason as string | undefined) ??
      (errorCode !== null ? A2A_ERROR_CODES[errorCode] ?? null : null);
    const errorMessage = err?.message ?? httpError;

    // Result shape differs by peer grammar. The AAA gateway answers the 1.0
    // verb with a 0.3-shaped body ({runId, sessionKey, status:'completed'}),
    // a spec-shaped peer answers {task:{id,status:{state}}}, and the gateway's
    // own error paths carry {taskId}. Read all three — never assume one.
    const result = (resp.result ?? {}) as Record<string, unknown>;
    const nestedTask = (result.task ?? {}) as Record<string, unknown>;
    const nestedStatus = (nestedTask.status ?? {}) as Record<string, unknown>;
    const taskId =
      (result.taskId as string | undefined) ??
      (result.id as string | undefined) ??
      (result.runId as string | undefined) ??
      (nestedTask.id as string | undefined) ??
      null;
    const statusObject =
      result.status && typeof result.status === "object"
        ? (result.status as Record<string, unknown>)
        : undefined;
    const rawState =
      (typeof result.status === "string" ? (result.status as string) : undefined) ??
      (statusObject?.state as string | undefined) ??
      (nestedStatus.state as string | undefined) ??
      (result.state as string | undefined);
    const taskState = normaliseTaskState(rawState);

    const outcome = classifyOutcome({
      hasJsonRpcError: Boolean(err),
      httpError,
      httpStatus: status,
      taskId,
    });
    const receipt: A2AReceipt = {
      state: outcome,
      operation,
      wireMethod,
      grammar,
      httpStatus: status,
      jsonRpcId: resp.id ?? id,
      taskId,
      taskState: taskId ? taskState : null,
      errorCode,
      errorReason,
      errorMessage,
      retryable: isRetryableRefusal(errorCode, errorReason),
      elapsedMs: Math.round(elapsedMs * 100) / 100,
      traceId,
      spanId,
      telemetry: null,
      raw,
    };

    if (this.opts.telemetry !== false) {
      receipt.telemetry = await exportSpan(
        {
          name: `a2a ${wireMethod}`,
          traceId,
          spanId,
          kind: 3,
          startTimeUnixNano: startNs.toString(),
          endTimeUnixNano: (startNs + BigInt(Math.round(elapsedMs * 1_000_000))).toString(),
          statusCode: outcome === "REFUSED" ? 2 : 1,
          attributes: a2aSpanAttributes({
            method: wireMethod,
            grammar,
            protocolVersion: A2A_PROTOCOL_VERSION,
            actorId: this.opts.actorId,
            targetAgent: target,
            gatewayUrl: this.baseUrl,
            envelopeDid: envelope?.from_did,
            taskId: taskId ?? undefined,
            taskState: taskId ? taskState : undefined,
            errorCode,
            errorReason,
          }),
        },
        { endpoint: this.opts.otlpEndpoint },
      );
    }

    return receipt;
  }

  /** Send a message to a named agent (A2A v1.0 `SendMessage`). */
  async sendMessage(
    targetAgent: string,
    text: string,
    options: {
      messageId?: string;
      grammar?: "1.0" | "0.3";
      issuedAt?: string;
      envelope?: A2AEnvelope;
    } = {},
  ): Promise<A2AReceipt> {
    const messageId = options.messageId ?? randomUUID();
    return this.call(
      "SendMessage",
      {
        message: {
          messageId,
          role: "ROLE_USER",
          // Part shape: the gateway's validator (AAA/a2a-server/a2a-part-types.js
          // §3.3) takes the type discriminator from `type` (canonical) or
          // `kind` (legacy) and REFUSES a bare `{text}` part — measured
          // 2026-11-29: -32600 "parts[0]: Each message part must have a
          // string type field". Two readings of A2A v1.0 §3.3 exist
          // (protobuf-oneof discriminator vs shape-based); this client
          // speaks the discriminator the federation's gateway enforces.
          parts: [{ type: "text", text }],
        },
        configuration: { agent: targetAgent },
      },
      {
        target: targetAgent,
        grammar: options.grammar,
        issuedAt: options.issuedAt,
        envelope: options.envelope,
      },
    );
  }

  /** Fetch a task (A2A v1.0 `GetTask`). */
  async getTask(
    taskId: string,
    options: { grammar?: "1.0" | "0.3"; envelope?: A2AEnvelope } = {},
  ): Promise<A2AReceipt> {
    return this.call(
      "GetTask",
      { id: taskId },
      { target: taskId, grammar: options.grammar, envelope: options.envelope },
    );
  }

  /** List tasks (A2A v1.0 `ListTasks`). */
  async listTasks(options: { grammar?: "1.0" | "0.3"; envelope?: A2AEnvelope } = {}): Promise<A2AReceipt> {
    return this.call(
      "ListTasks",
      {},
      { target: "gateway", grammar: options.grammar, envelope: options.envelope },
    );
  }

  /** Cancel a task (A2A v1.0 `CancelTask`). */
  async cancelTask(
    taskId: string,
    options: { grammar?: "1.0" | "0.3"; envelope?: A2AEnvelope } = {},
  ): Promise<A2AReceipt> {
    return this.call(
      "CancelTask",
      { id: taskId },
      { target: taskId, grammar: options.grammar, envelope: options.envelope },
    );
  }
}

/**
 * Send with automatic 1.0 → 0.3 downgrade.
 *
 * Downgrade only when the peer proves it does not know the 1.0 verb
 * (-32601 / -32009). A governance refusal is deterministic and is NEVER
 * resent under another grammar.
 */
export async function sendWithFallback(
  client: A2AClient,
  targetAgent: string,
  text: string,
): Promise<A2AReceipt> {
  const first = await client.sendMessage(targetAgent, text, { grammar: "1.0" });
  if (!shouldDowngradeTo03(first.errorCode, first.errorReason)) return first;
  // A pre-signed envelope carries one nonce and is bound to one grammar.
  // Replaying it on the 0.3 leg is -32013, not a downgrade.
  if (client.preSignedEnvelopeConsumed) return first;
  const second = await client.sendMessage(targetAgent, text, { grammar: "0.3" });
  return { ...second, raw: { first, second } };
}

export { shouldDowngradeTo03, isRetryableRefusal };
