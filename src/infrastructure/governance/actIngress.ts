/**
 * Federation ACT ingress gate for A-FORGE.
 *
 * Mirrors AAA governance/federation_act.py:
 *   - Collect ALL ACT candidates from every source
 *   - Identical values → normalize to one token
 *   - Distinct values → ACT_AMBIGUOUS (reject, execute nothing)
 *   - Present token → verify via arifOS fail-closed
 *
 * DITEMPA BUKAN DIBERI — Tokens are forged, not assumed.
 */

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { canonicalActorId, samePrincipal } from "../../domain/governance/identityCanon.js";

// D1 (F13 GO 2026-11-17): decision rows must carry the registry's canonical
// action_class. Before this every emit site passed nothing, so
// `opts.action_class || ""` wrote "" and M1 (which counts the MUTATE leg)
// stayed blind to every ACT-gated mutation the gate actually saw.
import { ACTION_REGISTRY } from "../../domain/governance/execution-authority.js";

const ARIFOS_BASE = process.env.ARIFOS_BASE_URL || "http://127.0.0.1:8088";
// D1 (F13 GO 2026-11-17): the federation's canonical decision ledger is
// /var/lib/arifos/act_decision_events — the SAME path F6 meters read
// (meters.py:F6_LEDGER_DIR). The old default wrote to an organ-local
// forge_work/<date>/ dir, so M1 could never see an A-FORGE row.
const ACT_DECISION_EVENT_DIR =
  process.env.ACT_DECISION_EVENT_DIR || "/var/lib/arifos/act_decision_events";
const ACT_TIMEOUT_MS = Number(process.env.ARIFOS_ACT_TIMEOUT_MS || "2500");
// P2.1 DUAL-ACCEPT (2026-08-07): Transition from SCT to ACT.
// Accepts both sct_v1.* (legacy) and act_v1.* (new) for one TTL cycle (~8h).
// After the grace period, drop sct_v1 acceptance.
const ACT_RE = /^(sct_v1|act_v1)\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?$/;

// ── Replay guard (T-03, F2 receipt 2026-09-27) ─────────────────────────
// In-process LRU bounded by max entries; jti entries evicted by FIFO once
// the cap is reached. Suitable for single-process A-FORGE; for HA / multi-
// replica deployments, swap this for a Redis-backed SET (ARIFOS_REDIS_URL).
const REPLAY_CACHE_MAX = Number(process.env.ARIFOS_REPLAY_CACHE_MAX || "4096");
const replayCache: Set<string> = new Set();
function _replayCacheTrim(): void {
  // Crude FIFO trim: when Set exceeds cap, drop oldest by re-inserting into
  // a fresh Set (Set iteration order = insertion order in JS).
  if (replayCache.size > REPLAY_CACHE_MAX) {
    const arr = Array.from(replayCache);
    replayCache.clear();
    for (const k of arr.slice(Math.floor(REPLAY_CACHE_MAX / 2))) {
      replayCache.add(k);
    }
  }
}

// ── Actor Identity Canonicalization ──────────────────────────────────────
// Mirrors arifOS _resolve_canonical_actor (session.py:1506).
// canonical_actor_id = lowercase, dash-not-underscore machine identifier.
// display_name (e.g. "ARIF") is human-only — never used for comparison.
// P0 FIX (2026-07-29): No scattered .toLowerCase() — one canonical source.
// Kernel ACT claims store the short sovereign form "arif"
// (arifOS CANONICAL_ACTORS["ARIF"].aliases). Binding must treat every
// sovereign handle as that same actor — not GitHub slug "ariffazil".
// Scar 2026-08-18: caller "arif-fazil" → ariffazil vs ACT "arif" locked
// the sovereign out of their own forge (ERR_ACT_BINDING_INVALID).
const SOVEREIGN_IDENTITY_MAP: Record<string, string> = {
  arif: "arif",
  ariffazil: "arif",
};
const ACTOR_ALIAS_MAP: Record<string, string> = {
  "arif-fazil": "arif",
  // FI agents: arifOS canonicalizes all 333-AGI lane actors to "333-agi"
  // in ACT token claims. Map each FI harness name so ACT binding checks pass.
  "opencode": "333-agi",
  "qwen-code": "333-agi",
  "kimi-code": "333-agi",
  "claude": "333-agi",
  "codex": "333-agi",
  "grok": "333-agi",
  "grok-build": "333-agi",
  "hermes": "333-agi",
  // P0 FIX (2026-08-14): arifOS mint_sct stores the canonical SHORT form
  // ("QWEN" for "qwen-code", per session_standing P0.10) in ACT actor
  // claims. canonicalizeActor lowercases it to "qwen" — which was missing
  // here, so ACT binding failed (ERR_ACT_BINDING_INVALID qwen vs 333-agi).
  "qwen": "333-agi",
  "kimi": "333-agi",
};

export function canonicalizeActor(raw: string | null | undefined): string {
  const s = (raw || "").trim();
  if (!s) return "anonymous";
  // Lane-prefixed forms: "kimi-code/FI-008" → "FI-008". 2026-10-02: kernel mints
  // ACT actor="FI-008" (short canonical) while harnesses pass "lane/FI-008";
  // the slash form fell through the alias map and hard-failed ACT binding
  // (ERR_ACT_BINDING_INVALID) despite a VALID signature — proven by zero-
  // transcription programmatic round-trip. Stripping runs AFTER the HMAC
  // signature gate (verification order: format→prefix→signature→expiry→actor),
  // so this loosens nothing cryptographically: identity is only ever matched
  // against a kernel-signed claim.
  const lastSlash = s.lastIndexOf("/");
  const stripped = lastSlash >= 0 ? s.slice(lastSlash + 1) : s;
  const normalized = stripped.toLowerCase().replace(/_/g, "-");
  if (SOVEREIGN_IDENTITY_MAP[normalized]) return SOVEREIGN_IDENTITY_MAP[normalized];
  if (ACTOR_ALIAS_MAP[normalized]) return ACTOR_ALIAS_MAP[normalized];
  return normalized;
}

export type ActGateResult =
  | { ok: true; actor?: string; lane_actor?: string; authority?: string; claims?: Record<string, unknown> }
  | {
      ok: false;
      error: string;
      message: string;
      actor?: string;
      extraction?: TokenExtraction;
    };

export type TokenSource = {
  location: string;
  fingerprint: string;
  length: number;
};

export type TokenExtraction =
  | {
      status: "ABSENT";
      sources: TokenSource[];
      source_count: number;
      unique_fingerprints: number;
    }
  | {
      status: "PRESENT";
      token: string;
      sources: TokenSource[];
      source_count: number;
      unique_fingerprints: number;
    }
  | {
      status: "AMBIGUOUS";
      sources: TokenSource[];
      source_count: number;
      unique_fingerprints: number;
      conflict_detected: true;
    };

function fingerprint(token: string): string {
  // Short non-reversible id for logs (not a crypto seal — just collision-resistant enough for audit)
  let h = 0;
  for (let i = 0; i < token.length; i++) {
    h = (Math.imul(31, h) + token.charCodeAt(i)) | 0;
  }
  return `fp:${(h >>> 0).toString(16).padStart(8, "0")}:${token.length}`;
}

function pushCandidate(
  sources: TokenSource[],
  unique: Map<string, string>,
  token: string,
  location: string,
): void {
  const t = token.trim();
  if (!t) return;
  const fp = fingerprint(t);
  sources.push({ location, fingerprint: fp, length: t.length });
  if (!unique.has(fp)) unique.set(fp, t);
}

/**
 * Collect ALL ACT candidates from args, nested _meta, explicit meta, and headers.
 * First-token-wins is FORBIDDEN — conflicts return AMBIGUOUS.
 */
export function extractActFromCall(
  args: Record<string, unknown> | null | undefined,
  opts: {
    headers?: Record<string, string> | null;
    meta?: Record<string, unknown> | null;
  } = {},
): TokenExtraction {
  const sources: TokenSource[] = [];
  const unique = new Map<string, string>();

  const a = args && typeof args === "object" ? args : {};

  // 1. Direct argument keys (P2.1: dual-accept sct + act)
  for (const key of ["session_token", "sct", "act", "arifos_sct"] as const) {
    const v = a[key];
    if (typeof v === "string" && v.trim()) {
      pushCandidate(sources, unique, v, `arguments.${key}`);
    }
  }

  // 2. Nested _meta in arguments
  const nested = a._meta;
  if (nested && typeof nested === "object") {
    const m = nested as Record<string, unknown>;
    for (const key of ["sct", "act", "session_token", "arifos_sct"] as const) {
      const v = m[key];
      if (typeof v === "string" && v.trim()) {
        pushCandidate(sources, unique, v, `arguments._meta.${key}`);
      }
    }
  }

  // 3. Explicit meta
  if (opts.meta && typeof opts.meta === "object") {
    for (const key of ["sct", "act", "session_token", "arifos_sct"] as const) {
      const v = opts.meta[key];
      if (typeof v === "string" && v.trim()) {
        pushCandidate(sources, unique, v, `_meta.${key}`);
      }
    }
  }

  // 4. HTTP headers
  if (opts.headers && typeof opts.headers === "object") {
    const lower: Record<string, string> = {};
    for (const [k, v] of Object.entries(opts.headers)) {
      lower[String(k).toLowerCase()] = String(v);
    }
    for (const key of ["x-arifos-sct", "x-session-token", "x-arifos-session-token"]) {
      const v = lower[key];
      if (v && v.trim()) {
        pushCandidate(sources, unique, v, `header.${key}`);
      }
    }
    const auth = lower["authorization"] || "";
    if (auth.toLowerCase().startsWith("bearer ")) {
      const token = auth.slice(7).trim();
      if (token.startsWith("sct_v1.") || token.startsWith("act_v1.") || token.startsWith("arifos.v1.")) {
        pushCandidate(sources, unique, token, "header.authorization");
      }
    }
  }

  const source_count = sources.length;
  const unique_fingerprints = unique.size;

  if (unique_fingerprints === 0) {
    return { status: "ABSENT", sources, source_count, unique_fingerprints: 0 };
  }
  if (unique_fingerprints === 1) {
    const token = unique.values().next().value as string;
    return {
      status: "PRESENT",
      token,
      sources,
      source_count,
      unique_fingerprints: 1,
    };
  }
  return {
    status: "AMBIGUOUS",
    sources,
    source_count,
    unique_fingerprints,
    conflict_detected: true,
  };
}

/**
 * Legacy helper — returns single token or null.
 * Prefer extractActFromCall for conflict detection.
 * Returns null on ABSENT or AMBIGUOUS (never silently picks first).
 */
export function extractActFromArgs(
  args: Record<string, unknown> | null | undefined,
): string | null {
  const ext = extractActFromCall(args);
  if (ext.status === "PRESENT") return ext.token;
  return null;
}

function formatOk(act: string): boolean {
  return act.length >= 16 && ACT_RE.test(act);
}

/**
 * Production startup invariant.
 * production + FORGE_ACT_REQUIRE_MUTATE=0 → FATAL (exit before bind).
 */
export function assertActMutationGateOrExit(
  env: NodeJS.ProcessEnv = process.env,
): { required: boolean; enforced: boolean; bypass_profile: "none" | "dev" } {
  const isProduction =
    env.NODE_ENV === "production" ||
    env.AF_FORGE_ENV === "production" ||
    env.AF_PROFILE === "production";
  // P2.1 DUAL-ACCEPT: honor both old (FORGE_SCT_REQUIRE_MUTATE) and new (FORGE_ACT_REQUIRE_MUTATE)
  const raw = env.FORGE_ACT_REQUIRE_MUTATE ?? env.FORGE_SCT_REQUIRE_MUTATE;
  const bypass =
    raw === "0" || String(raw || "").toLowerCase() === "false";
  const enforced = !bypass;

  if (isProduction && bypass) {
    console.error(
      "[FATAL] FORGE_ACT_REQUIRE_MUTATE=0 is forbidden in production. " +
        "ACT mutation gate must be enforced (set FORGE_ACT_REQUIRE_MUTATE=1 or unset). " +
        `NODE_ENV=${env.NODE_ENV} AF_FORGE_ENV=${env.AF_FORGE_ENV}`,
    );
    process.exit(1);
  }

  return {
    required: true,
    enforced,
    bypass_profile: bypass ? "dev" : "none",
  };
}

/** Health payload fragment for act_mutation_gate (never exits). */
export function actMutationGateHealth(
  env: NodeJS.ProcessEnv = process.env,
): {
  required: boolean;
  enforced: boolean;
  bypass_profile: "none" | "dev";
  env: string;
} {
  const isProduction =
    env.NODE_ENV === "production" ||
    env.AF_FORGE_ENV === "production" ||
    env.AF_PROFILE === "production";
  // P2.1 DUAL-ACCEPT
  const raw = env.FORGE_ACT_REQUIRE_MUTATE ?? env.FORGE_SCT_REQUIRE_MUTATE;
  const bypass = raw === "0" || String(raw || "").toLowerCase() === "false";
  if (isProduction && bypass) {
    // Health path must not exit mid-request if misconfigured at runtime —
    // report the violation instead. Startup uses assertActMutationGateOrExit.
    return {
      required: true,
      enforced: false,
      bypass_profile: "dev",
      env: "production_violation",
    };
  }
  return {
    required: true,
    enforced: !bypass,
    bypass_profile: bypass ? "dev" : "none",
    env: isProduction ? "production" : "non-production",
  };
}

/**
 * Verify ACT locally (no arifOS roundtrip) — CANONICAL cross-domain verifier.
 *
 * Handles the arifOS kernel wire format (act_v1.<b64url(json)>.<hmac_hex16>)
 * exactly. Exported as the bridge entry point for A-FORGE (see actBridge.ts).
 *
 * Canonical wire format (arifOS session.py _sign_session_payload):
 *   <base64url(payload_json)>.<hmac_hex_trunc16>
 *
 * The act_v1. prefix is canonical; sct_v1. is accepted during the migration
 * window. HMAC uses SHA-256 with ARIFOS_SESSION_SECRET, truncated to 16 hex chars
 * (64 bits) matching arifOS session.py[:16]. Both sides MUST use identical
 * truncation until a coordinated upgrade to full HMAC is deployed.
 *
 * P0 FIX (2026-07-29): HMAC-SHA256 signature is NOW verified against
 * the shared ARIFOS_SESSION_SECRET. Previously the signature was
 * extracted but never checked — a fail-open path that accepted any
 * well-formed payload regardless of who signed it.
 *
 * Verification order: format → prefix → HMAC signature → expiry → actor → authority.
 * Any failure returns {ok:false} BEFORE claims are parsed.
 */
export function verifyLocalAct(
  act: string,
  opts: { expectedActor?: string | null; requiredAuthority?: string },
): ActGateResult | null {
  try {
    // ── 1. Format check: exactly 3 segments ────────────────────────────
    const parts = act.split(".");
    if (parts.length !== 3 || (parts[0] !== "act_v1" && parts[0] !== "sct_v1")) {
      // Malformed token — no legacy fallthrough. A token with wrong segment
      // count can never be valid. Return hard error rather than null to
      // prevent arifOS roundtrip on clearly-invalid tokens.
      return { ok: false, error: "ERR_ACT_MALFORMED", message: `Expected act_v1|sct_v1.<payload>.<sig> (3 segments), got ${parts.length}` };
    }

    const [_prefix, payloadB64, sigHex] = parts;

    // ── 2. HMAC-SHA256 signature verification (P0 FIX + G2 2026-08-30) ─
    // Dual-length verification (legacy compat window):
    //   64-hex sig → FULL 256-bit compare (all tokens minted after the G2
    //                upgrade — arifOS session.py / act_token.py emit full)
    //   16-hex sig → legacy 64-bit compare (compat window; legacy tokens
    //                expire per TTL, then this branch can be retired)
    // Reject signatures shorter than 16 hex chars (truncation floor).
    if (!sigHex || sigHex.length < 16) {
      return { ok: false, error: "ERR_ACT_SIGNATURE_SHORT", message: "HMAC signature too short" };
    }

    // T-04 (F2 receipt 2026-09-27): attacker-selectable HMAC downgrade to
    // 64-bit compare is structurally weak. Server-side policy: in production
    // mode, REQUIRE 64-hex signature after a grace-period cutoff date.
    // Grace-period cutoff = 2026-10-27T00:00:00Z (30 days from this receipt).
    // Pre-cutoff: legacy 16-hex accepted (compat window for in-flight tokens).
    // Post-cutoff: hard-reject anything below 64 hex chars.
    const T04_CUTOFF_MS = Date.parse("2026-10-27T00:00:00Z");
    const T04_NOW_MS = Date.now();
    const T04_POST_CUTOFF =
      Number.isFinite(T04_CUTOFF_MS) && T04_NOW_MS >= T04_CUTOFF_MS;
    const T04_ENFORCE_FULL =
      T04_POST_CUTOFF || process.env.ARIFOS_REQUIRE_FULL_HMAC === "1";
    if (T04_ENFORCE_FULL && sigHex.length !== 64) {
      return {
        ok: false,
        error: "ERR_ACT_SIGNATURE_NOT_FULL",
        message:
          "HMAC signature must be 64 hex chars (256-bit) — the legacy 16-hex " +
          "compat window closed 2026-10-27T00:00:00Z (T-04, F2 receipt 2026-09-27).",
      };
    }

    const secret = process.env.ARIFOS_SESSION_SECRET;
    if (!secret) {
      return { ok: false, error: "ERR_ACT_NO_SECRET", message: "ARIFOS_SESSION_SECRET not configured" };
    }
    const expectedFull = crypto
      .createHmac("sha256", secret)
      .update(payloadB64, "ascii")
      .digest("hex");
    const isFullLength = sigHex.length === 64;
    const expectedCmp = isFullLength ? expectedFull : expectedFull.slice(0, 16);
    const receivedCmp = isFullLength ? sigHex : sigHex.slice(0, 16);
    if (!crypto.timingSafeEqual(Buffer.from(expectedCmp, "ascii"), Buffer.from(receivedCmp, "ascii"))) {
      return { ok: false, error: "ERR_ACT_SIGNATURE_INVALID", message: "HMAC-SHA256 signature mismatch" };
    }

    // ── 3. Decode payload ──────────────────────────────────────────────
    const payloadB64Std = payloadB64.replace(/-/g, "+").replace(/_/g, "/");
    const payloadJson = Buffer.from(payloadB64Std, "base64").toString("utf-8");
    const claims = JSON.parse(payloadJson) as Record<string, unknown>;

    // ── 4. Version check (P2.1: dual-accept act_v and sct_v) ──────────
    const tokenVersion = (claims.act_v ?? claims.sct_v) as number | undefined;
    if (tokenVersion !== 1) {
      return { ok: false, error: "ACT_VERSION", message: `Unsupported ACT version: ${tokenVersion}` };
    }

    // ── 5. Expiry check ────────────────────────────────────────────────
    const exp = claims.exp as number | undefined;
    if (exp && Date.now() / 1000 > exp) {
      return { ok: false, error: "ACT_EXPIRED", message: `Token expired at ${new Date(exp * 1000).toISOString()}` };
    }
    const nbf = claims.nbf as number | undefined;
    if (nbf && Date.now() / 1000 < nbf) {
      return { ok: false, error: "ACT_NOT_YET_VALID", message: `Token not valid before ${new Date(nbf * 1000).toISOString()}` };
    }

    // ── 5b. Replay guard (T-03, F2 receipt 2026-09-27) ────────────────
    // Tokens with a `jti` (JWT ID) claim are checked against a TTL-bounded
    // in-process LRU cache. Tokens without `jti` are accepted but flagged
    // (legacy SCT carry-over); once arifOS mint path emits jti universally,
    // set ARIFOS_REQUIRE_JTI=1 to hard-reject jti-less tokens.
    const jti = claims.jti as string | undefined;
    if (jti) {
      if (replayCache.has(jti)) {
        return {
          ok: false,
          error: "ERR_ACT_REPLAY",
          message: `Token jti=${jti} already seen within replay window.`,
        };
      }
      replayCache.add(jti);
      _replayCacheTrim();
    } else if (process.env.ARIFOS_REQUIRE_JTI === "1") {
      return {
        ok: false,
        error: "ERR_ACT_NO_JTI",
        message: "Token missing jti claim and ARIFOS_REQUIRE_JTI=1.",
      };
    }

    // ── 6. Actor + Delegation binding (P2.1 TOKEN HANDOFF) ─────────────
    // Decoupled from crypto: signature passed, now we check governance claims.
    // Three acceptance paths:
    //   (a) Direct: ACT actor matches the expected caller
    //   (b) Delegated: ACT was delegated FROM the expected caller (Token Handoff)
    //   (c) Audience: ACT audience matches the tool domain
    // Any other mismatch → ERR_ACT_BINDING_INVALID (governance rejection, NOT crypto)
    const rawActor = String(claims.canonical_actor_id || claims.actor || claims.act || "");
    const actor = canonicalizeActor(rawActor);
    const authority = String(claims.auth || claims.authority || "OBSERVE_ONLY");
    const requiredAuthority = opts.requiredAuthority || "OBSERVE_ONLY";

    if (opts.expectedActor) {
      const expected = canonicalizeActor(opts.expectedActor);
      const delegatedFrom = claims.delegated_from
        ? canonicalizeActor(String(claims.delegated_from))
        : null;

      // IDENTITY_CANON v1 (2026-10-22): same-principal check FIRST — one rule
      // for every surface (contracts/IDENTITY_CANON.md). The scattered
      // SOVEREIGN_IDENTITY_MAP / ACTOR_ALIAS_MAP scar patches above are
      // demoted to legacy fallback; `claude/opus-5.5` vs `CLAUDE`,
      // `arif-fazil` vs `arif`, `ARIF_FAZIL` vs `ariffazil` all resolve.
      const samePrin = samePrincipal(rawActor, String(opts.expectedActor));

      // Path (a): Direct actor match
      const directMatch = actor === expected || samePrin;
      // Path (b): Delegation — the ACT's delegator matches the caller
      const delegationMatch =
        (delegatedFrom !== null && delegatedFrom === expected) ||
        (claims.delegated_from ? samePrincipal(String(claims.delegated_from), String(opts.expectedActor)) : false);
      // Path (c): Audience — ACT was minted for a specific domain
      const audienceMatch = false; // Reserved for aud claim check (Phase 2)

      if (!directMatch && !delegationMatch && !audienceMatch) {
        const reason = delegatedFrom !== null
          ? `ACT actor "${actor}" delegated from "${delegatedFrom}" but caller is "${expected}" — delegation chain broken`
          : `ACT actor "${actor}" (raw: "${rawActor}") vs caller "${expected}" (raw: "${opts.expectedActor}")`;
        return {
          ok: false,
          error: "ERR_ACT_BINDING_INVALID",
          message: reason,
        };
      }
    }

    // ── 7. Authority rank check ────────────────────────────────────────
    // F13 ruling 2026-10-22: PRINCIPAL ≠ LANE. `actor` is the principal per
    // IDENTITY_CANON (claude/opus-5.5 → CLAUDE); `lane_actor` is the FATWA-K1
    // lane label (→ 333-agi) kept for lane routing only. The principal never
    // follows the lane map.
    const principal = canonicalActorId(rawActor) ?? actor;

    const RANK = ["OBSERVE_ONLY", "OPERATOR", "LIMITED_MUTATE", "FULL", "SOVEREIGN"];
    if (!RANK.includes(requiredAuthority) || !RANK.includes(authority)) {
      return { ok: false, error: "UNKNOWN_AUTHORITY", message: `${authority} / required ${requiredAuthority}` };
    }
    if (RANK.indexOf(authority) < RANK.indexOf(requiredAuthority)) {
      return { ok: false, error: "INSUFFICIENT_AUTHORITY", message: `ACT ${authority} < required ${requiredAuthority}` };
    }

    return { ok: true, actor: principal, lane_actor: actor, authority, claims };
  } catch {
    return null; // Can't decode — fall through to arifOS
  }
}

/**
 * T-06 helper (restored 2026-09-27 by 333-AGI audit — referenced at the
 * ARIFOS_ENFORCE_FLOORS gate below but never defined in 99232241, leaving
 * HEAD with a red tsc build). True when the required authority is at
 * MUTATE level or above; read-only lanes (OBSERVE_ONLY, OPERATOR) are
 * NEVER floor-blocked, per the T-06 Option A contract.
 */
function isMutateOrAbove(requiredAuthority: string): boolean {
  const RANK = ["OBSERVE_ONLY", "OPERATOR", "LIMITED_MUTATE", "FULL", "SOVEREIGN"];
  const i = RANK.indexOf(requiredAuthority);
  return i >= RANK.indexOf("LIMITED_MUTATE");
}

/**
 * Verify ACT — local decode first, arifOS roundtrip as fallback.
 * P2.1 fix (2026-07-28): primary path is local. arifOS has no "validate"
 * init mode; calling arif_init(mode="validate") falls through to mode="init"
 * which tries to create a new session — failing on every valid token.
 */
export async function verifyFederationAct(
  act: string | null | undefined,
  opts: {
    expectedActor?: string | null;
    requiredAuthority?: string;
    /** T-06 (F2 receipt 2026-09-27): apex scalars passed by caller for
     *  fail-closed gate enforcement. When provided AND ARIFOS_ENFORCE_FLOORS=1,
     *  MUTATE+ tokens are hard-rejected if any threshold is breached. */
    apex?: { G?: number; W3?: number; [k: string]: number | undefined };
  } = {},
): Promise<ActGateResult> {
  const requiredAuthority = opts.requiredAuthority || "OBSERVE_ONLY";
  if (!act) {
    return { ok: false, error: "ACT_MISSING", message: "No ACT provided" };
  }
  if (!formatOk(act)) {
    return {
      ok: false,
      error: "ACT_MALFORMED",
      message: `ACT does not match act_v1|sct_v1 shape: ${act.slice(0, 24)}...`,
    };
  }

  // P2.1: Local decode is the primary path (no arifOS roundtrip needed)
  const local = verifyLocalAct(act, opts);
  // FIX-FALLBACK (F13 2026-11-17): a local crypto failure is not a
  // trustworthy rejection — the kernel holds the authoritative ACT secret,
  // not A-FORGE's ARIFOS_SESSION_SECRET. Fall through to the arifOS roundtrip
  // below and let the kernel accept/reject. Governance rejections
  // (binding/authority/replay/expiry/version) still return locally.
  const LOCAL_CRYPTO_ERRORS = new Set([
    "ERR_ACT_SIGNATURE_INVALID",
    "ERR_ACT_SIGNATURE_SHORT",
    "ERR_ACT_SIGNATURE_NOT_FULL",
    "ERR_ACT_NO_SECRET",
  ]);
  const localCryptoFailure =
    local !== null && !local.ok && LOCAL_CRYPTO_ERRORS.has(local.error);
  if (local && !localCryptoFailure) {
    // T-06 (F2 receipt 2026-09-27): floor enforcement at ACT gate (Option A).
    // After local crypto+claims pass, check replicated apex scalars against
    // canonical thresholds. Only enforced when:
    //   (1) caller provided apex scalars (verified measurement), AND
    //   (2) token authority is MUTATE or higher (read-only never blocked), AND
    //   (3) ARIFOS_ENFORCE_FLOORS=1 (opt-in until AGY/ASI ratification).
    const T06_ENABLED = process.env.ARIFOS_ENFORCE_FLOORS === "1";
    if (T06_ENABLED && opts.apex && local.ok && isMutateOrAbove(requiredAuthority)) {
      const breaches: string[] = [];
      const G = opts.apex.G;
      const W3 = opts.apex.W3;
      const G_THRESHOLD = 0.80;
      const W3_THRESHOLD = 0.75;
      if (typeof G === "number" && G < G_THRESHOLD) {
        breaches.push(`G=${G}<${G_THRESHOLD}`);
      }
      if (typeof W3 === "number" && W3 < W3_THRESHOLD) {
        breaches.push(`W3=${W3}<${W3_THRESHOLD}`);
      }
      if (breaches.length > 0) {
        return {
          ok: false,
          error: "ERR_ACT_FLOOR_HOLD",
          message:
            `ACT_MUTATE blocked by floor breach (T-06 Option A). Breaches: ${breaches.join(", ")}. ` +
            `Source apex scalars caller-attested; arifOS kernel holds verdict_floor_guard.`,
        };
      }
    }
    return local;
  }

  // ── arifOS fallback (for legacy tokens or format drift) ────────────
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ACT_TIMEOUT_MS);
    const res = await fetch(`${ARIFOS_BASE}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "arif_init",
          arguments: {
            // F13 2026-11-17: mode=validate (tools.py:12661) returns
            // {valid, claims, error, authority} via verify_act — the shape this
            // fallback parses. mode=init created a session and returned no
            // `valid` field, so every valid kernel ACT became ACT_INVALID.
            mode: "validate",
            // input contract: session_id must be stated explicitly (tools.py
            // validate handler reads it; session_token alone -> MISSING_INPUT)
            session_id: act,
            actor_id: opts.expectedActor || undefined,
          },
        },
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (!res.ok) {
      return {
        ok: false,
        error: "ARIFOS_HTTP_ERROR",
        message: `arifOS returned HTTP ${res.status}`,
      };
    }

    let text = await res.text();
    if (text.includes("data:")) {
      const lines = text.split("\n").filter((l) => l.startsWith("data:"));
      text = lines.length ? lines[lines.length - 1].slice(5).trim() : text;
    }
    const data = JSON.parse(text) as Record<string, unknown>;
    let result = (data.result as Record<string, unknown>) || {};

    const content = result.content as Array<{ text?: string }> | undefined;
    if (Array.isArray(content) && content[0]?.text) {
      try {
        const parsed = JSON.parse(content[0].text) as Record<string, unknown>;
        if (parsed && typeof parsed === "object") {
          if ("valid" in parsed || "claims" in parsed) result = parsed;
          else if (parsed.result && typeof parsed.result === "object") {
            result = parsed.result as Record<string, unknown>;
          } else result = parsed;
        }
      } catch {
        /* keep result */
      }
    }

    if (!result.valid) {
      return {
        ok: false,
        error: "ACT_INVALID",
        message: String(result.error || "arifOS rejected ACT"),
      };
    }
    const claims = (result.claims as Record<string, unknown>) || null;
    if (!claims || typeof claims !== "object") {
      return {
        ok: false,
        error: "ACT_CLAIMS_MISSING",
        message: "valid=true without claims — not an ACT receipt",
      };
    }
    const actor = String(claims.actor || claims.actor_id || "");
    const authority = String(claims.auth || claims.authority || "OBSERVE_ONLY");

    if (opts.expectedActor && actor && actor !== opts.expectedActor) {
      return {
        ok: false,
        error: "ACTOR_MISMATCH",
        message: `ACT actor ${actor} does not match caller ${opts.expectedActor}`,
      };
    }

    const RANK = ["OBSERVE_ONLY", "OPERATOR", "LIMITED_MUTATE", "FULL", "SOVEREIGN"];
    if (!RANK.includes(requiredAuthority) || !RANK.includes(authority)) {
      return {
        ok: false,
        error: "UNKNOWN_AUTHORITY",
        message: `authority band not recognised: ${authority} / required ${requiredAuthority}`,
      };
    }
    if (RANK.indexOf(authority) < RANK.indexOf(requiredAuthority)) {
      return {
        ok: false,
        error: "INSUFFICIENT_AUTHORITY",
        message: `ACT authority ${authority} < required ${requiredAuthority}`,
      };
    }

    return { ok: true, actor, authority, claims };
  } catch (err) {
    return {
      ok: false,
      error: "ARIFOS_UNREACHABLE",
      message: `arifOS unreachable (${err instanceof Error ? err.message : String(err)}); ACT rejected (fail-closed)`,
    };
  }
}

/**
 * Ingress gate for A-FORGE tool handlers.
 *
 * - Conflicting token sources → ACT_AMBIGUOUS (reject)
 * - ACT present → must verify (fail closed)
 * - requireAct=true and missing → ACT_REQUIRED
 * - otherwise allow (backward-compatible OBSERVE)
 */

// ── A-MAP (F13 2026-11-17): MCP tool + mutation sub-action -> ACTION_REGISTRY ──
// The 8-tier classifier is unchanged. This bridge only names the canonical
// action key for the ACT decision row: a filesystem write is recorded as
// MUTATE (write_file) while the engine still gates it as EXECUTE_REVERSIBLE.
const MCP_ACTION_MAP: Record<string, Record<string, string>> = {
  forge_filesystem: {
    write: "write_file",
    patch: "edit_file",
    move: "write_file",
    restore: "write_file",
    delete: "rm_rf",
  },
  forge_vault: { write: "vault_seal", seal: "vault_seal" },
  forge_git: { commit: "git_commit", push: "git_push", force_push: "git_force_push" },
  forge_docker: { exec: "docker_exec" },
};

function _mappedActionClass(
  toolName: string,
  args: Record<string, unknown> | null | undefined,
): string {
  const mode = String(
    (args && (args.mode ?? args.operation ?? args.verb ?? args.action)) || "",
  ).toLowerCase();
  const mapped = MCP_ACTION_MAP[toolName]?.[mode];
  if (!mapped) return "";
  return ACTION_REGISTRY[mapped]?.action_class || "";
}

export async function gateToolIngress(
  toolName: string,
  args: Record<string, unknown>,
  opts: {
    requireAct?: boolean;
    requiredAuthority?: string;
    headers?: Record<string, string> | null;
    meta?: Record<string, unknown> | null;
    /** Fallback ACT token derived from a validated session (P2.1 fix for ACT_GATE regression) */
    sessionFallbackToken?: string | null;
    /** D1: the class the caller gated on (classifyTool), stamped into the row */
    actionClass?: string;
    /** FI-010 causal correlation identifiers (never fabricated when absent) */
    correlation?: {
      binding_id?: string;
      consent_id?: string;
      seal_verdict_id?: string;
      receipt_id?: string;
      execution_state?: string;
    };
  } = {},
): Promise<ActGateResult | { ok: true; skipped: true }> {
  // D1: the caller (mcp/core.ts) already classified the call with
  // classifyTool(); ACTION_REGISTRY is only a fallback for legacy names.
  // Preferring the caller is what keeps the row's class equal to the class
  // the gate actually gated on.
  const actionClass =
    _mappedActionClass(toolName, args) ||
    opts.actionClass ||
    (ACTION_REGISTRY as Record<string, { action_class?: string }>)[toolName]?.action_class ||
    "";

  const extraction = extractActFromCall(args, {
    headers: opts.headers,
    meta: opts.meta,
  });
  const actor =
    (typeof args.actor_id === "string" && args.actor_id) ||
    (typeof args.actor === "string" && args.actor) ||
    null;

  const strField = (k: string): string =>
    typeof args?.[k] === "string" ? (args[k] as string).trim() : "";
  const correlation = {
    binding_id: opts.correlation?.binding_id || strField("f6_binding_id") || strField("binding_id"),
    consent_id: opts.correlation?.consent_id || strField("consent_scope_id") || strField("consent_id"),
    seal_verdict_id: opts.correlation?.seal_verdict_id || strField("seal_verdict_id"),
    receipt_id: opts.correlation?.receipt_id || strField("receipt_id"),
    execution_state: opts.correlation?.execution_state || strField("execution_state"),
  };

  if (extraction.status === "AMBIGUOUS") {
    emitDecisionEvent({
      action_class: actionClass,
      tool: toolName, decision: "REJECT", reason_code: "ACT_AMBIGUOUS",
      actor_id: actor || undefined, require_act: true,
      act_source_count: extraction.source_count,
      act_unique_tokens: extraction.unique_fingerprints,
      extraction_locations: extraction.sources.map(s => s.location),
      ...correlation,
    });
    return {
      ok: false,
      error: "ACT_AMBIGUOUS",
      message:
        `Tool "${toolName}" received ${extraction.unique_fingerprints} distinct ` +
        `ACT tokens from ${extraction.source_count} sources. ` +
        `All sources must carry the same token. Execution refused.`,
      actor: actor || undefined,
      extraction,
    };
  }

  if (extraction.status === "ABSENT") {
    // P2.1 FIX (2026-07-27): ACT_GATE regression — when session_token isn't
    // explicitly passed but a validated session exists, use the session's
    // ACT as fallback. This restores the autonomous seal path broken when
    // arif_init OBSERVE_ONLY tokens stopped being forwarded to forge_vault.
    if (opts.sessionFallbackToken) {
      const verified = await verifyFederationAct(opts.sessionFallbackToken, {
        expectedActor: actor,
        requiredAuthority: opts.requiredAuthority || "OBSERVE_ONLY",
      });
      if (verified.ok) {
        emitDecisionEvent({
          action_class: actionClass,
          tool: toolName, decision: "ALLOW", reason_code: "OK_SESSION_FALLBACK",
          actor_id: verified.actor || actor || undefined,
          require_act: true,
          act_fingerprint: opts.sessionFallbackToken
            ? `sha256:${crypto.createHash("sha256").update(opts.sessionFallbackToken).digest("hex").slice(0, 16)}`
            : "",
          ...correlation,
        });
        return verified;
      }
      // Fallback failed — continue to normal ACT_REQUIRED path
    }
    if (opts.requireAct) {
      emitDecisionEvent({
        action_class: actionClass,
        tool: toolName, decision: "REJECT", reason_code: "ACT_REQUIRED",
        actor_id: actor || undefined, require_act: true,
        ...correlation,
      });
      return {
        ok: false,
        error: "ACT_REQUIRED",
        message: `Tool "${toolName}" requires session_token (mint via arif_init)`,
        actor: actor || undefined,
        extraction,
      };
    }
    emitDecisionEvent({
      action_class: actionClass,
      tool: toolName, decision: "ALLOW", reason_code: "OK_NO_ACT_OBSERVE",
      actor_id: actor || undefined, require_act: false,
      ...correlation,
    });
    return { ok: true, skipped: true };
  }

  const verified = await verifyFederationAct(extraction.token, {
    expectedActor: actor,
    requiredAuthority: opts.requiredAuthority || "OBSERVE_ONLY",
  });
  if (!verified.ok) {
    emitDecisionEvent({
      action_class: actionClass,
      tool: toolName, decision: "REJECT", reason_code: verified.error || "ACT_INVALID",
      actor_id: actor || undefined, require_act: true,
      act_fingerprint: extraction.sources.length > 0
        ? `sha256:${crypto.createHash("sha256").update(extraction.token).digest("hex").slice(0, 16)}`
        : "",
      act_source_count: extraction.source_count,
      act_unique_tokens: extraction.unique_fingerprints,
      extraction_locations: extraction.sources.map(s => s.location),
      ...correlation,
    });
    return { ...verified, extraction };
  }
  emitDecisionEvent({
    action_class: actionClass,
    tool: toolName, decision: "ALLOW", reason_code: "OK",
    actor_id: verified.actor || actor || undefined,
    require_act: true,
    act_fingerprint: `sha256:${crypto.createHash("sha256").update(extraction.token).digest("hex").slice(0, 16)}`,
    act_source_count: extraction.source_count,
    act_unique_tokens: extraction.unique_fingerprints,
    extraction_locations: extraction.sources.map(s => s.location),
    ...correlation,
  });
  return verified;
}

// ── PR4 Decision Event Emitter ────────────────────────────────────────────
// Writes structured ACT decision events to the same JSONL directory used by
// Python organs (GEOX, WELL, WEALTH, arifOS). Format matches
// AAA/governance/act_decision_event.py ActDecisionEvent schema v1.

interface DecisionEvent {
  schema: "act_decision_event.v1";
  schema_id: string;
  event_id: string;
  trace_id: string;
  ts: string;
  organ: string;
  tool: string;
  action_class: string;
  required_authority: string;
  require_act: boolean;
  decision: "ALLOW" | "REJECT";
  reason_code: string;
  actor_id: string;
  act_fingerprint: string;
  act_source_count: number;
  act_unique_tokens: number;
  registry_source: string;
  registry_known: boolean;
  extraction_locations: string[];
  binding_id: string;
  consent_id: string;
  seal_verdict_id: string;
  receipt_id: string;
  execution_state: string;
  meta: Record<string, unknown>;
}

function newEventId(): string {
  const hex = crypto.randomBytes(6).toString("hex");
  return `sde-${hex}`;
}

function newTraceId(): string {
  const hex = crypto.randomBytes(8).toString("hex");
  return `trc-${hex}`;
}

function emitDecisionEvent(opts: {
  tool: string;
  decision: "ALLOW" | "REJECT";
  reason_code: string;
  actor_id?: string;
  action_class?: string;
  require_act?: boolean;
  act_fingerprint?: string;
  act_source_count?: number;
  act_unique_tokens?: number;
  extraction_locations?: string[];
  trace_id?: string;
  binding_id?: string;
  consent_id?: string;
  seal_verdict_id?: string;
  receipt_id?: string;
  execution_state?: string;
}): void {
  try {
    const dir = process.env.ACT_DECISION_EVENT_DIR || ACT_DECISION_EVENT_DIR;
    const day = new Date().toISOString().slice(0, 10);
    const filePath = path.join(dir, `act_decisions_${day}.jsonl`);
    fs.mkdirSync(dir, { recursive: true });

    const correlationMeta: Record<string, string> = {};
    if (opts.binding_id) correlationMeta.binding_id = opts.binding_id;
    if (opts.consent_id) correlationMeta.consent_id = opts.consent_id;
    if (opts.seal_verdict_id) correlationMeta.seal_verdict_id = opts.seal_verdict_id;
    if (opts.receipt_id) correlationMeta.receipt_id = opts.receipt_id;
    if (opts.execution_state) correlationMeta.execution_state = opts.execution_state;

    const event: DecisionEvent = {
      schema: "act_decision_event.v1",
      schema_id: "https://arif-fazil.com/schema/act_decision_event/v1",
      event_id: newEventId(),
      trace_id: opts.trace_id || newTraceId(),
      ts: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      organ: "aforge",
      tool: opts.tool,
      action_class: opts.action_class || "",
      required_authority: "",
      require_act: opts.require_act ?? false,
      decision: opts.decision,
      reason_code: opts.reason_code,
      actor_id: opts.actor_id || "anonymous",
      act_fingerprint: opts.act_fingerprint || "",
      act_source_count: opts.act_source_count ?? 0,
      act_unique_tokens: opts.act_unique_tokens ?? 0,
      registry_source: "actIngress.ts",
      registry_known: true,
      extraction_locations: opts.extraction_locations || [],
      binding_id: opts.binding_id || "",
      consent_id: opts.consent_id || "",
      seal_verdict_id: opts.seal_verdict_id || "",
      receipt_id: opts.receipt_id || "",
      execution_state: opts.execution_state || "",
      meta: Object.keys(correlationMeta).length > 0 ? { correlation: correlationMeta } : {},
    };

    const line = JSON.stringify(event, Object.keys(event).sort()) + "\n";
    fs.appendFileSync(filePath, line, "utf-8");
  } catch (_err) {
    // Fail-open for observability — never block the gate on log write failure
  }
}
