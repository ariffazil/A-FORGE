/**
 * Asymmetric ACT v2 (Ed25519) public-key verifier for A-FORGE.
 *
 * Consumer holds PUBLIC key(s) only; arifOS kernel holds the private signing key.
 * Wire format (canonical, cross-language Python <-> Node.js):
 *   act_v2.<base64url(sorted_compact_json)>.<base64url(ed25519_sig_64b)>
 * Signed bytes:
 *   ASCII("act_v2." + payload_b64url)
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";

export const ACT_V2_PREFIX = "act_v2";
export const ACT_V2_VERSION = 2;
export const DEFAULT_ED25519_PUBLIC_KEY_PATH = "/etc/arifos/act-ed25519-public.pem";
export const DEFAULT_ED25519_KID = "arifos-act-ed25519-v1";

const B64URL_RE = /^[A-Za-z0-9_-]+$/;

export type ActVerifyMode = "dual" | "ed25519_only";

export type Ed25519VerifyResult =
  | { ok: true; claims: Record<string, unknown> }
  | { ok: false; error: string; message: string };

export function getActVerifyMode(env: NodeJS.ProcessEnv = process.env): ActVerifyMode {
  const raw = (env.ARIFOS_ACT_VERIFY_MODE || "dual").trim().toLowerCase();
  if (raw === "dual" || raw === "ed25519_only") {
    return raw;
  }
  return "ed25519_only";
}

function parseEd25519PublicKey(pem: string): crypto.KeyObject {
  const key = crypto.createPublicKey(pem);
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error(`Expected ed25519 public key, got ${String(key.asymmetricKeyType)}`);
  }
  return key;
}

export function resolveEd25519PublicKeys(
  env: NodeJS.ProcessEnv = process.env,
): { keys: Record<string, crypto.KeyObject>; error?: string } {
  const keys: Record<string, crypto.KeyObject> = {};
  const keyringRaw = (env.ARIFOS_ACT_ED25519_KEYRING_JSON || "").trim();
  if (keyringRaw) {
    try {
      const parsed = JSON.parse(keyringRaw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { keys: {}, error: "ARIFOS_ACT_ED25519_KEYRING_JSON must be a JSON object" };
      }
      for (const [kid, pem] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof pem === "string" && pem.trim()) {
          keys[kid] = parseEd25519PublicKey(pem);
        }
      }
      return { keys };
    } catch (err) {
      return {
        keys: {},
        error: `Invalid ARIFOS_ACT_ED25519_KEYRING_JSON: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  const kid = (env.ARIFOS_ACT_ED25519_KID || "").trim() || DEFAULT_ED25519_KID;
  const pemEnv = (env.ARIFOS_ACT_ED25519_PUBLIC_KEY_PEM || "").trim();
  if (pemEnv) {
    try {
      keys[kid] = parseEd25519PublicKey(pemEnv);
      return { keys };
    } catch (err) {
      return {
        keys: {},
        error: `Invalid ARIFOS_ACT_ED25519_PUBLIC_KEY_PEM: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  const pubFile = (env.ARIFOS_ACT_ED25519_PUBLIC_KEY_FILE || "").trim();
  if (pubFile) {
    try {
      const pem = fs.readFileSync(pubFile, "utf-8");
      keys[kid] = parseEd25519PublicKey(pem);
      return { keys };
    } catch (err) {
      return {
        keys: {},
        error: `Failed reading ARIFOS_ACT_ED25519_PUBLIC_KEY_FILE (${pubFile}): ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  try {
    if (fs.existsSync(DEFAULT_ED25519_PUBLIC_KEY_PATH)) {
      const pem = fs.readFileSync(DEFAULT_ED25519_PUBLIC_KEY_PATH, "utf-8");
      keys[kid] = parseEd25519PublicKey(pem);
    }
  } catch (err) {
    return {
      keys: {},
      error: `Failed reading default Ed25519 public key: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  return { keys };
}

export function verifyEd25519ActToken(
  token: string,
  env: NodeJS.ProcessEnv = process.env,
): Ed25519VerifyResult {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== ACT_V2_PREFIX) {
    return {
      ok: false,
      error: "ERR_ACT_MALFORMED",
      message: `Expected act_v2.<payload>.<sig> (3 segments), got ${parts.length}`,
    };
  }
  const [, payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64 || !B64URL_RE.test(payloadB64) || !B64URL_RE.test(sigB64)) {
    return {
      ok: false,
      error: "ERR_ACT_ED25519_SIGNATURE_INVALID",
      message: "ACT v2 payload or signature encoding invalid",
    };
  }

  const sigBuf = Buffer.from(sigB64, "base64url");
  if (sigBuf.length !== 64) {
    return {
      ok: false,
      error: "ERR_ACT_ED25519_SIGNATURE_INVALID",
      message: `Ed25519 signature must decode to 64 bytes, got ${sigBuf.length}`,
    };
  }

  let claims: Record<string, unknown>;
  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf-8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        ok: false,
        error: "ERR_ACT_PAYLOAD",
        message: "ACT v2 payload must be a JSON object",
      };
    }
    claims = parsed as Record<string, unknown>;
  } catch {
    return {
      ok: false,
      error: "ERR_ACT_PAYLOAD",
      message: "ACT v2 payload JSON parse failed",
    };
  }

  if (claims.act_v !== ACT_V2_VERSION) {
    return {
      ok: false,
      error: "ACT_VERSION",
      message: `Unsupported ACT v2 version: ${String(claims.act_v)}`,
    };
  }
  if (claims.alg !== "Ed25519") {
    return {
      ok: false,
      error: "ERR_ACT_ED25519_ALG_MISMATCH",
      message: `Invalid ACT v2 alg claim: ${String(claims.alg)}`,
    };
  }

  const { keys, error } = resolveEd25519PublicKeys(env);
  if (error || Object.keys(keys).length === 0) {
    return {
      ok: false,
      error: "ERR_ACT_ED25519_NO_PUBLIC_KEY",
      message: error || "No Ed25519 public key configured for ACT v2 verification",
    };
  }

  const tokKid = typeof claims.kid === "string" ? claims.kid : "";
  const pubKey = tokKid ? keys[tokKid] : undefined;
  if (!pubKey) {
    return {
      ok: false,
      error: "ERR_ACT_ED25519_UNKNOWN_KID",
      message: `Unknown Ed25519 key id: ${tokKid || "(missing)"}`,
    };
  }

  const signingInput = Buffer.from(`${ACT_V2_PREFIX}.${payloadB64}`, "ascii");
  let verified = false;
  try {
    verified = crypto.verify(null, signingInput, pubKey, sigBuf);
  } catch {
    verified = false;
  }
  if (!verified) {
    return {
      ok: false,
      error: "ERR_ACT_ED25519_SIGNATURE_INVALID",
      message: "Ed25519 signature verification failed",
    };
  }

  const nowSec = Date.now() / 1000;
  const exp = claims.exp as number | undefined;
  if (typeof exp === "number" && nowSec > exp) {
    return {
      ok: false,
      error: "ACT_EXPIRED",
      message: `Token expired at ${new Date(exp * 1000).toISOString()}`,
    };
  }
  const nbf = claims.nbf as number | undefined;
  if (typeof nbf === "number" && nowSec < nbf) {
    return {
      ok: false,
      error: "ACT_NOT_YET_VALID",
      message: `Token not valid before ${new Date(nbf * 1000).toISOString()}`,
    };
  }

  return { ok: true, claims };
}
