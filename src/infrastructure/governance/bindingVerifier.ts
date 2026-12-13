/**
 * Execution-time F6 AuthorityBinding verifier for A-FORGE.
 *
 * Replaces bare non-empty `seal_verdict_id` truthiness checks with a real
 * authenticated, fail-closed execution-time verification call against arifOS
 * (`POST /kernel/f6/binding/verify`).
 */

import { createHash, createHmac } from "node:crypto";

export interface BindingVerifyRequest {
  binding_id?: string | null;
  seal_verdict_id?: string | null;
  actor_id: string;
  action: string;
  resource: string;
  scope?: string | null;
  params?: Record<string, unknown>;
  manifest?: string | Record<string, unknown>;
  approved_action_hash?: string | null;
  consume_nonce?: boolean;
  require_consent?: boolean;
  act_token?: string | null;
}

export interface BindingVerifyResult {
  ok: boolean;
  decision: string;
  reason: string;
  reason_code?: string;
  binding_id?: string | null;
  checked_at_execution_time: boolean;
}

const DEFAULT_BASE_URL = "http://127.0.0.1:8088";
const DEFAULT_TIMEOUT_MS = 2500;

/**
 * Deterministic compact sorted-key JSON serialization matching Python:
 * `json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)`.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",") + "]";
  }
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec)
    .filter((k) => rec[k] !== undefined)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(rec[k])).join(",") + "}";
}

/**
 * Cross-language lowercase 64-hex SHA-256 fingerprint matching Python
 * `canonical_action_fingerprint(payload)`.
 */
export function canonicalActionFingerprint(payload: unknown): string {
  if (typeof payload === "string") {
    const trimmed = payload.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        return createHash("sha256").update(canonicalJson(parsed), "utf-8").digest("hex");
      } catch {
        // Fall through to raw string digest if not valid JSON
      }
    }
    return createHash("sha256").update(payload, "utf-8").digest("hex");
  }
  return createHash("sha256").update(canonicalJson(payload), "utf-8").digest("hex");
}

function isCleanIdentifier(raw: string | null | undefined): raw is string {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (trimmed.length < 4 || trimmed !== raw) return false;
  if (/\s/.test(trimmed)) return false;
  return true;
}

export async function verifyExecutionBinding(
  req: BindingVerifyRequest,
  opts: {
    baseUrl?: string;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    sessionSecret?: string;
  } = {},
): Promise<BindingVerifyResult> {
  const bindingId = typeof req.binding_id === "string" ? req.binding_id : "";
  const sealId = typeof req.seal_verdict_id === "string" ? req.seal_verdict_id : "";

  if (!bindingId.trim() && !sealId.trim()) {
    return {
      ok: false,
      decision: "REJECT_BYPASS",
      reason: "missing binding_id and seal_verdict_id at execution boundary",
      reason_code: "MISSING_BINDING_ID",
      checked_at_execution_time: true,
    };
  }

  if (bindingId && !isCleanIdentifier(bindingId)) {
    return {
      ok: false,
      decision: "MALFORMED_BINDING",
      reason: "malformed binding_id",
      reason_code: "MALFORMED_BINDING",
      checked_at_execution_time: true,
    };
  }
  if (sealId && !isCleanIdentifier(sealId)) {
    return {
      ok: false,
      decision: "MALFORMED_BINDING",
      reason: "malformed seal_verdict_id",
      reason_code: "MALFORMED_BINDING",
      checked_at_execution_time: true,
    };
  }

  const actToken = typeof req.act_token === "string" ? req.act_token.trim() : "";
  const secret = (opts.sessionSecret ?? process.env.ARIFOS_SESSION_SECRET ?? "").trim();
  if (!actToken && !secret) {
    return {
      ok: false,
      decision: "UNAUTHENTICATED_CLIENT",
      reason: "no act_token or ARIFOS_SESSION_SECRET configured for binding verification",
      reason_code: "UNAUTHENTICATED_CLIENT",
      checked_at_execution_time: true,
    };
  }

  const manifestWire =
    req.manifest !== undefined && typeof req.manifest !== "string"
      ? canonicalJson(req.manifest)
      : req.manifest;

  const bodyStr = JSON.stringify({
    binding_id: bindingId || undefined,
    seal_verdict_id: sealId || undefined,
    actor_id: req.actor_id || "",
    action: req.action || "",
    resource: req.resource || "",
    scope: req.scope ?? undefined,
    params: req.params ?? {},
    manifest: manifestWire,
    approved_action_hash: req.approved_action_hash ?? undefined,
    consume_nonce: req.consume_nonce ?? true,
    require_consent: req.require_consent ?? false,
  });

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (actToken) {
    headers["Authorization"] = `Bearer ${actToken}`;
  } else {
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = createHmac("sha256", secret).update(`${ts}.${bodyStr}`, "utf-8").digest("hex");
    headers["X-ArifOS-Binding-Timestamp"] = ts;
    headers["X-ArifOS-Binding-Signature"] = sig;
  }

  const baseUrl = (
    opts.baseUrl ||
    process.env.ARIFOS_BASE_URL ||
    DEFAULT_BASE_URL
  ).replace(/\/+$/, "");
  const timeoutMs = opts.timeoutMs ?? Number(process.env.ARIFOS_BINDING_TIMEOUT_MS || DEFAULT_TIMEOUT_MS);
  const fetchFn = opts.fetchImpl ?? fetch;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetchFn(`${baseUrl}/kernel/f6/binding/verify`, {
      method: "POST",
      headers,
      body: bodyStr,
      signal: controller.signal,
    });

    const rawText = await res.text();
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      return {
        ok: false,
        decision: "UNKNOWN",
        reason: `arifOS binding verifier returned non-JSON HTTP ${res.status}`,
        reason_code: "INVALID_RESPONSE",
        checked_at_execution_time: true,
      };
    }

    const decision = String(data.decision || (res.ok ? "UNKNOWN" : "REJECT_BYPASS"));
    const reasonCode = String(data.reason_code || decision);
    const reason = String(data.reason || `${reasonCode} (HTTP ${res.status})`);
    const valid = res.ok && data.valid === true && decision === "ALLOW";

    return {
      ok: valid,
      decision,
      reason,
      reason_code: reasonCode,
      binding_id: (data.binding_id as string | null | undefined) ?? (bindingId || null),
      checked_at_execution_time: true,
    };
  } catch (err) {
    return {
      ok: false,
      decision: "ARIFOS_BINDING_UNREACHABLE",
      reason: `arifOS binding verifier unreachable (${err instanceof Error ? err.message : String(err)}); fail-closed`,
      reason_code: "ARIFOS_BINDING_UNREACHABLE",
      checked_at_execution_time: true,
    };
  } finally {
    clearTimeout(timer);
  }
}
