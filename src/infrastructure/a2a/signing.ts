/**
 * A2A signing — two named profiles, one key store.
 *
 * The federation runs TWO signature shapes and they are not interchangeable:
 *
 *   profile "card-jws"      A2A v1.0 §8.4 — JWS (RFC 7515) detached payload
 *                           over JCS (RFC 8785) canonical card. Verified by
 *                           the AAA gateway at POST /federation/register
 *                           (server.js `verifyInboundAgentCardSignature`,
 *                           Path A) against the federation JWKS trust root.
 *
 *   profile "a2a-envelope"  A2A message envelope — raw hex Ed25519 over the
 *                           gateway's canonical bytes {from_did,to_did,
 *                           task_id,task_type,issued_at,nonce}. Verified by
 *                           `federation_envelope.js::verifyA2ASignature`.
 *
 * Both are produced here so a client never invents a third shape. The
 * canonicalisation below is byte-compatible with the gateway's own code
 * (test/a2aClient.test.ts asserts against the live fixtures).
 *
 * @module infrastructure/a2a/signing
 */

import { createPrivateKey, createPublicKey, sign as nodeSign, verify as nodeVerify } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** RFC 8410 PKCS8 prefix for a raw 32-byte Ed25519 seed. */
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

export type SigningProfile = "card-jws" | "a2a-envelope";

export interface Ed25519Key {
  privateKey: ReturnType<typeof createPrivateKey>;
  publicKey: ReturnType<typeof createPublicKey>;
}

/**
 * Load an actor's Ed25519 key.
 *
 * The seed store is the federation's existing one: a 64-hex-character seed
 * per actor under `/root/AAA/auth/keys` (the same store `envelope_v1.js`
 * signs ingress capsules with). No new key material is minted here.
 */
export function loadActorKey(actorId: string, keyDir?: string): Ed25519Key {
  const dir = keyDir ?? process.env.AAA_ENVELOPE_KEY_DIR ?? "/root/AAA/auth/keys";
  const file = join(dir, `${actorId}_private.key`);
  const hex = readFileSync(file, "utf8").trim();
  const seed = Buffer.from(hex, "hex");
  if (seed.length !== 32) {
    throw new Error(`A2A signing: ${file} is not a 32-byte hex seed`);
  }
  const der = Buffer.concat([PKCS8_ED25519_PREFIX, seed]);
  const privateKey = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  const publicKey = createPublicKey(privateKey);
  return { privateKey, publicKey };
}

/**
 * JCS (RFC 8785) canonical JSON — recursive key sort, compact separators.
 *
 * Byte-compatible with the gateway's `canonicalJsonSort()` helper
 * (AAA/a2a-server/server.js): keys sorted by UTF-16 code unit, no
 * whitespace, values serialised with JSON.stringify semantics.
 */
export function canonicalizeJcs(value: unknown): string {
  const walk = (v: unknown): unknown => {
    if (v === null || typeof v !== "object") return v;
    if (Array.isArray(v)) return v.map(walk);
    const src = v as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(src).sort()) out[key] = walk(src[key]);
    return out;
  };
  return JSON.stringify(walk(value));
}

export function base64url(buf: Buffer | string): string {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf, "utf8");
  return b.toString("base64url");
}

/**
 * Sign an A2A Agent Card as a detached JWS over its JCS canonical form.
 *
 * RFC 7515 §5.2 detached payload: the `protected` header and the `signature`
 * travel; the payload is recomputed by the verifier from the card itself, so
 * the `signatures` field is EXCLUDED from the signed bytes (a signature
 * cannot cover itself). `proofValue_note` is excluded too — the gateway
 * excludes it as a legacy artefact.
 */
export function signCardJws(
  card: Record<string, unknown>,
  key: Ed25519Key,
  kid?: string,
): { protected: string; signature: string } {
  const unsigned: Record<string, unknown> = { ...card };
  delete unsigned.signatures;
  delete unsigned.proofValue_note;

  const header = kid ? { alg: "EdDSA", kid, typ: "JOSE" } : { alg: "EdDSA", typ: "JOSE" };
  const protectedHeader = base64url(JSON.stringify(header));
  const payload = base64url(canonicalizeJcs(unsigned));
  const signingInput = Buffer.from(`${protectedHeader}.${payload}`, "utf8");
  const signature = nodeSign(null, signingInput, key.privateKey);
  return { protected: protectedHeader, signature: base64url(signature) };
}

/**
 * Verify a detached card JWS — the exact algorithm the gateway uses, so a
 * locally-signed card is known-good before it is ever registered.
 */
export function verifyCardJws(
  card: Record<string, unknown>,
  signatureEntry: { protected: string; signature: string },
  publicKey: Ed25519Key["publicKey"],
): { ok: boolean; reason?: string } {
  try {
    const unsigned: Record<string, unknown> = { ...card };
    delete unsigned.signatures;
    delete unsigned.proofValue_note;
    const payload = base64url(canonicalizeJcs(unsigned));
    const signingInput = Buffer.from(`${signatureEntry.protected}.${payload}`, "utf8");
    const sig = Buffer.from(signatureEntry.signature, "base64url");
    const ok = nodeVerify(null, signingInput, publicKey, sig);
    return ok ? { ok: true } : { ok: false, reason: "SIGNATURE_MISMATCH" };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : "VERIFY_ERROR" };
  }
}

/**
 * The A2A message envelope fields the gateway signs over.
 * Order matters: the gateway serialises with the key list sorted.
 */
export interface A2AEnvelope {
  from_did: string;
  to_did?: string;
  task_id?: string;
  task_type?: string;
  issued_at?: string;
  nonce?: string;
  /** Sender actor — checked against the DID's actor list (NOT signed). */
  actor_id?: string;
  session_id?: string;
  signature?: string;
}

/**
 * Canonical bytes for the A2A envelope signature.
 *
 * Mirrors `buildEnvelopeCanonicalBytes()` in AAA/a2a-server/federation_envelope.js
 * exactly: the six fields, sorted keys, compact JSON.
 */
export function buildEnvelopeCanonicalBytes(envelope: A2AEnvelope): Buffer {
  const fields = {
    from_did: envelope.from_did || "",
    to_did: envelope.to_did || "",
    task_id: envelope.task_id || "",
    task_type: envelope.task_type || "",
    issued_at: envelope.issued_at || "",
    nonce: envelope.nonce || "",
  };
  return Buffer.from(
    JSON.stringify(fields, Object.keys(fields).sort()),
    "utf8",
  );
}

/** Sign the A2A envelope — raw hex Ed25519 over the canonical bytes. */
export function signA2AEnvelope(envelope: A2AEnvelope, key: Ed25519Key): A2AEnvelope {
  const canonical = buildEnvelopeCanonicalBytes(envelope);
  const sig = nodeSign(null, canonical, key.privateKey);
  return { ...envelope, signature: sig.toString("hex") };
}

/** Verify an A2A envelope signature with the sender's public key. */
export function verifyA2AEnvelope(
  envelope: A2AEnvelope,
  publicKey: Ed25519Key["publicKey"],
): { ok: boolean; reason?: string } {
  if (!envelope.signature) return { ok: false, reason: "MISSING_SIGNATURE" };
  const canonical = buildEnvelopeCanonicalBytes(envelope);
  const sig = Buffer.from(envelope.signature, "hex");
  const ok = nodeVerify(null, canonical, publicKey, sig);
  return ok ? { ok: true } : { ok: false, reason: "SIGNATURE_MISMATCH" };
}
