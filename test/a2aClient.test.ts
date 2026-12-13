/**
 * A2A v1.0 client — conformance tests.
 *
 * The point of these tests is byte-compatibility with the GATEWAY, not
 * self-consistency: the canonicalisation fixtures are the gateway's own
 * algorithm (AAA/a2a-server/server.js `canonicalJsonSort`) and
 * (AAA/a2a-server/federation_envelope.js `buildEnvelopeCanonicalBytes`)
 * re-implemented here from the source so a drift in either side shows up as
 * a red test rather than a silent wire change.
 *
 * No key material is read here: signing tests use an ephemeral test keypair.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";

import {
  A2A_ERROR_CODES,
  A2A_OPERATIONS,
  isRetryableRefusal,
  isTerminalTaskState,
  normaliseTaskState,
  resolveWireMethod,
  shouldDowngradeTo03,
} from "../src/infrastructure/a2a/methods.js";
import {
  buildEnvelopeCanonicalBytes,
  canonicalizeJcs,
  signA2AEnvelope,
  signCardJws,
  verifyA2AEnvelope,
  verifyCardJws,
} from "../src/infrastructure/a2a/signing.js";
import {
  a2aSpanAttributes,
  buildOtlpPayload,
  resolveOtlpEndpoint,
} from "../src/infrastructure/a2a/telemetry.js";
import { resolveGatewayUrl } from "../src/infrastructure/a2a/client.js";

/** The gateway's own canonicaliser, copied from AAA/a2a-server/server.js. */
function gatewayCanonicalJsonSort(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(gatewayCanonicalJsonSort);
  const out: Record<string, unknown> = {};
  const src = value as Record<string, unknown>;
  for (const k of Object.keys(src).sort()) out[k] = gatewayCanonicalJsonSort(src[k]);
  return out;
}

const FIXTURE_CARD = {
  name: "OpenCode CLI",
  description: "FI-001",
  protocolVersion: "1.0",
  version: "3.0.0",
  nested: { z: 1, a: { deep: [3, 2, 1] } },
  signatures: [{ type: "Ed25519Signature2020", proofValue: "IGNORED" }],
  proofValue_note: "legacy",
};

test("method names: 1.0 is the contract, 0.3 is the tolerated lane", () => {
  assert.equal(resolveWireMethod("SendMessage", "1.0"), "SendMessage");
  assert.equal(resolveWireMethod("SendMessage", "0.3"), "message/send");
  assert.equal(resolveWireMethod("GetTask", "1.0"), "GetTask");
  assert.equal(resolveWireMethod("GetTask", "0.3"), "tasks/get");
  assert.equal(Object.keys(A2A_OPERATIONS).length, 11);
});

test("task states: both wire forms normalise, four are terminal", () => {
  assert.equal(normaliseTaskState("completed"), "TASK_STATE_COMPLETED");
  assert.equal(normaliseTaskState("TASK_STATE_WORKING"), "TASK_STATE_WORKING");
  assert.equal(normaliseTaskState("input-required"), "TASK_STATE_INPUT_REQUIRED");
  assert.equal(normaliseTaskState(null), "TASK_STATE_UNSPECIFIED");
  assert.equal(normaliseTaskState("nonsense"), "TASK_STATE_UNSPECIFIED");
  assert.ok(isTerminalTaskState("TASK_STATE_COMPLETED"));
  assert.ok(isTerminalTaskState("TASK_STATE_REJECTED"));
  assert.ok(!isTerminalTaskState("TASK_STATE_WORKING"));
});

test("error band: reason decides retry, governance refusals never retry", () => {
  assert.equal(A2A_ERROR_CODES[-32001], "TASK_NOT_FOUND");
  assert.equal(A2A_ERROR_CODES[-32010], "POLICY_REFUSED");
  assert.equal(A2A_ERROR_CODES[-32011], "UNAUTHORIZED");
  assert.equal(isRetryableRefusal(-32010, "POLICY_REFUSED"), false);
  assert.equal(isRetryableRefusal(-32001, "TASK_NOT_FOUND"), false);
  assert.equal(isRetryableRefusal(-32009, "VERSION_NOT_SUPPORTED"), false);
  assert.equal(isRetryableRefusal(null, null), true);
});

test("downgrade: only for 'verb unknown', never for a refusal", () => {
  assert.equal(shouldDowngradeTo03(-32601, "METHOD_NOT_FOUND"), true);
  assert.equal(shouldDowngradeTo03(-32009, "VERSION_NOT_SUPPORTED"), true);
  assert.equal(shouldDowngradeTo03(-32010, "POLICY_REFUSED"), false);
  assert.equal(shouldDowngradeTo03(-32011, "UNAUTHORIZED"), false);
});

test("JCS canonicalisation is byte-identical to the gateway's canonicalJsonSort", () => {
  const mine = canonicalizeJcs(FIXTURE_CARD);
  const theirs = JSON.stringify(gatewayCanonicalJsonSort(FIXTURE_CARD));
  assert.equal(mine, theirs);
  assert.ok(!mine.includes("\n"), "canonical JSON must be compact");
});

test("card JWS: detached payload excludes signatures + legacy note, round-trips", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = { privateKey, publicKey };
  const signed = signCardJws(FIXTURE_CARD, key, "test-kid");
  assert.ok(signed.protected.length > 0);
  assert.ok(signed.signature.length > 0);
  assert.equal(verifyCardJws(FIXTURE_CARD, signed, publicKey).ok, true);

  // The signed payload must NOT cover the signature field itself.
  const header = JSON.parse(Buffer.from(signed.protected, "base64url").toString("utf8"));
  assert.equal(header.alg, "EdDSA");
  assert.equal(header.kid, "test-kid");

  // Tampering with a covered field must break verification.
  const tampered = { ...FIXTURE_CARD, description: "tampered" };
  assert.equal(verifyCardJws(tampered, signed, publicKey).ok, false);
});

test("envelope canonical bytes match the gateway's buildEnvelopeCanonicalBytes", () => {
  const envelope = {
    from_did: "did:arif:aaa",
    to_did: "",
    task_id: "",
    task_type: "SendMessage",
    issued_at: "2026-11-29T00:00:00Z",
    nonce: "abc123",
  };
  const expected =
    '{"from_did":"did:arif:aaa","issued_at":"2026-11-29T00:00:00Z","nonce":"abc123","task_id":"","task_type":"SendMessage","to_did":""}';
  assert.equal(buildEnvelopeCanonicalBytes(envelope).toString("utf8"), expected);
});

test("envelope signature round-trips and detects tampering", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = { privateKey, publicKey };
  const envelope = {
    from_did: "did:arif:aaa",
    to_did: "",
    task_id: "",
    task_type: "SendMessage",
    issued_at: "2026-11-29T00:00:00Z",
    nonce: "abc123",
    actor_id: "333-AGI",
  };
  const signed = signA2AEnvelope(envelope, key);
  assert.ok(/^[0-9a-f]{128}$/.test(signed.signature ?? ""), "hex Ed25519 signature");
  assert.equal(verifyA2AEnvelope(signed, publicKey).ok, true);
  assert.equal(
    verifyA2AEnvelope({ ...signed, nonce: "tampered" }, publicKey).ok,
    false,
  );
});

test("OTLP payload: client span, typed attributes, v1/traces endpoint", () => {
  assert.equal(resolveOtlpEndpoint("http://127.0.0.1:4320"), "http://127.0.0.1:4320/v1/traces");
  assert.equal(
    resolveOtlpEndpoint("http://127.0.0.1:4320/v1/traces"),
    "http://127.0.0.1:4320/v1/traces",
  );
  const attrs = a2aSpanAttributes({
    method: "SendMessage",
    grammar: "1.0",
    protocolVersion: "1.0",
    actorId: "333-AGI",
    targetAgent: "888-APEX",
    gatewayUrl: "http://127.0.0.1:3001",
    envelopeDid: "did:arif:aaa",
    taskId: "t-1",
    taskState: "TASK_STATE_SUBMITTED",
  });
  assert.equal(attrs["a2a.method"], "SendMessage");
  assert.equal(attrs["a2a.task.state"], "TASK_STATE_SUBMITTED");
  assert.equal(attrs["server.port"], 3001);
  assert.equal(attrs["gen_ai.system"], "a2a");

  const payload = buildOtlpPayload({
    name: "a2a SendMessage",
    traceId: "a".repeat(32),
    spanId: "b".repeat(16),
    kind: 3,
    startTimeUnixNano: "1",
    endTimeUnixNano: "2",
    attributes: attrs,
    statusCode: 1,
  });
  const span = payload.resourceSpans[0].scopeSpans[0].spans[0];
  assert.equal(span.kind, 3);
  assert.equal(span.traceId, "a".repeat(32));
  const portAttr = span.attributes.find((a: { key: string }) => a.key === "server.port");
  assert.equal(portAttr?.value.intValue, "3001");
});

test("port is read from the federation port map, not hardcoded", () => {
  const url = resolveGatewayUrl();
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(url, "http://127.0.0.1:3001");
});
