import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  canonicalActionFingerprint,
  canonicalJson,
  canonicalReceiptHash,
  commitExecutionReceipt,
  computeActFingerprint,
  signExecutionReceiptHmac,
  verifyExecutionBinding,
} from "../src/infrastructure/governance/bindingVerifier.js";
import { buildFlowReceipt, withFlowReceipt } from "../src/interfaces/mcp/core.js";
import { forgeSkill } from "../src/domain/forge/skill/skillForge.js";
import { gateToolIngress } from "../src/infrastructure/governance/actIngress.js";

test("FI-010: missing or malformed binding/seal fails closed locally", async () => {
  const missing = await verifyExecutionBinding({
    actor_id: "333-AGI",
    action: "forge_skill",
    resource: "skill:arifos:forge_x",
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.decision, "REJECT_BYPASS");

  const malformed = await verifyExecutionBinding({
    binding_id: "bad id with spaces",
    actor_id: "333-AGI",
    action: "forge_skill",
    resource: "skill:arifos:forge_x",
  });
  assert.equal(malformed.ok, false);
  assert.equal(malformed.decision, "MALFORMED_BINDING");
});

test("FI-010: unauthenticated client (no secret and no act_token) fails closed locally", async () => {
  const prevSecret = process.env.ARIFOS_SESSION_SECRET;
  delete process.env.ARIFOS_SESSION_SECRET;
  let calledFetch = false;
  try {
    const res = await verifyExecutionBinding(
      {
        binding_id: "f6b-12345678",
        actor_id: "333-AGI",
        action: "forge_skill",
        resource: "skill:arifos:forge_x",
      },
      {
        fetchImpl: (async () => {
          calledFetch = true;
          return new Response("{}", { status: 200 });
        }) as typeof fetch,
      },
    );
    assert.equal(calledFetch, false);
    assert.equal(res.ok, false);
    assert.equal(res.decision, "UNAUTHENTICATED_CLIENT");
  } finally {
    if (prevSecret !== undefined) process.env.ARIFOS_SESSION_SECRET = prevSecret;
  }
});

test("FI-010: HMAC-SHA256 and Bearer auth headers + arbitrary seal rejection", async () => {
  const secret = "fi010-shared-secret-32-bytes-minimum";
  let capturedHeaders: Record<string, string> = {};
  let capturedBody = "";

  const mockFailFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    capturedHeaders = (init?.headers as Record<string, string>) || {};
    capturedBody = String(init?.body || "");
    return new Response(
      JSON.stringify({
        valid: false,
        decision: "UNKNOWN",
        reason_code: "BINDING_NOT_FOUND",
        checked_at_execution_time: true,
      }),
      { status: 403, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  const verifyRes = await verifyExecutionBinding(
    {
      seal_verdict_id: "arbitrary-fake-seal-123",
      actor_id: "333-AGI",
      action: "forge_skill",
      resource: "skill:arifos:forge_test",
    },
    { fetchImpl: mockFailFetch, sessionSecret: secret },
  );
  assert.equal(verifyRes.ok, false);
  assert.equal(verifyRes.decision, "UNKNOWN");

  const ts = capturedHeaders["X-ArifOS-Binding-Timestamp"];
  const sig = capturedHeaders["X-ArifOS-Binding-Signature"];
  assert.ok(ts && /^\d+$/.test(ts));
  const expectedSig = createHmac("sha256", secret).update(`${ts}.${capturedBody}`, "utf-8").digest("hex");
  assert.equal(sig, expectedSig);

  // Bearer token path
  const bearerRes = await verifyExecutionBinding(
    {
      seal_verdict_id: "arbitrary-fake-seal-123",
      actor_id: "333-AGI",
      action: "forge_skill",
      resource: "skill:arifos:forge_test",
      act_token: "act_v1.dummy.sig",
    },
    { fetchImpl: mockFailFetch },
  );
  assert.equal(bearerRes.ok, false);
  assert.equal(capturedHeaders["Authorization"], "Bearer act_v1.dummy.sig");

  // Single-chokepoint rejection in forgeSkill
  let verifierCalls = 0;
  const skillRes = await forgeSkill({
    intent: "Attempt to register kernel tool using arbitrary non-empty seal string",
    domain: "arifos",
    target_tool_name: "forge_bad_test",
    actor_id: "333-AGI",
    seal_verdict_id: "arbitrary-fake-seal-123",
    bindingVerifier: (req) => {
      verifierCalls += 1;
      return verifyExecutionBinding(req, { fetchImpl: mockFailFetch, sessionSecret: secret });
    },
  });
  assert.equal(verifierCalls, 1);
  assert.equal(skillRes.status, "DORMANT");
  assert.equal(skillRes.llm_used, false);
  assert.match(skillRes.message, /F13\/F6 AUTHORITY REJECTED/);
});

test("FI-010: expired, revoked, replayed, wrong-actor, and unreachable all fail closed", async () => {
  const secret = "fi010-shared-secret-32-bytes-minimum";
  for (const decision of [
    "REJECT_EXPIRED",
    "REJECT_REVOKED",
    "REJECT_REPLAY",
    "REJECT_DELEGATION",
  ]) {
    const res = await verifyExecutionBinding(
      {
        binding_id: "f6b-12345678",
        seal_verdict_id: "SEAL-chain-123",
        actor_id: "wrong-actor",
        action: "forge_skill",
        resource: "skill:arifos:forge_x",
      },
      {
        sessionSecret: secret,
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({ valid: false, decision, reason_code: decision }),
            { status: 403 },
          )) as typeof fetch,
      },
    );
    assert.equal(res.ok, false);
    assert.equal(res.decision, decision);
  }

  const unreachable = await verifyExecutionBinding(
    {
      binding_id: "f6b-12345678",
      actor_id: "333-AGI",
      action: "forge_skill",
      resource: "skill:arifos:forge_x",
    },
    {
      sessionSecret: secret,
      fetchImpl: (async () => {
        throw new Error("ECONNREFUSED");
      }) as typeof fetch,
    },
  );
  assert.equal(unreachable.ok, false);
  assert.equal(unreachable.decision, "ARIFOS_BINDING_UNREACHABLE");
});

test("FI-010: canonicalJson and canonicalActionFingerprint are key-order invariant", () => {
  const a = { z: 1, a: { d: true, b: [3, 2, 1] }, text: "maruah" };
  const b = { text: "maruah", a: { b: [3, 2, 1], d: true }, z: 1 };
  assert.equal(canonicalJson(a), '{"a":{"b":[3,2,1],"d":true},"text":"maruah","z":1}');
  assert.equal(canonicalActionFingerprint(a), canonicalActionFingerprint(b));
  assert.equal(
    canonicalActionFingerprint(JSON.stringify(a)),
    canonicalActionFingerprint(b),
  );
});

test("FI-010: valid ALLOW verification passes", async () => {
  const res = await verifyExecutionBinding(
    {
      binding_id: "f6b-valid-001",
      seal_verdict_id: "SEAL-chain-valid",
      actor_id: "333-AGI",
      action: "forge_skill",
      resource: "skill:arifos:forge_ok",
      manifest: { intent: "ok", domain: "arifos" },
      approved_action_hash: canonicalActionFingerprint({ domain: "arifos", intent: "ok" }),
    },
    {
      sessionSecret: "fi010-shared-secret-32-bytes-minimum",
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            valid: true,
            decision: "ALLOW",
            reason_code: "ALLOW",
            binding_id: "f6b-valid-001",
            checked_at_execution_time: true,
          }),
          { status: 200 },
        )) as typeof fetch,
    },
  );
  assert.equal(res.ok, true);
  assert.equal(res.decision, "ALLOW");
  assert.equal(res.binding_id, "f6b-valid-001");
});

test("FI-010: gateToolIngress stamps correlation IDs into ACT decision event JSONL", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fi010-act-"));
  const prevDir = process.env.ACT_DECISION_EVENT_DIR;
  process.env.ACT_DECISION_EVENT_DIR = tmpDir;

  try {
    const res = await gateToolIngress(
      "forge_filesystem",
      {
        mode: "write",
        actor_id: "333-AGI",
        f6_binding_id: "f6b-corr-001",
        consent_scope_id: "scope-corr-001",
        seal_verdict_id: "SEAL-corr-001",
        receipt_id: "rcpt-corr-001",
      },
      {
        requireAct: true,
        actionClass: "EXECUTE_REVERSIBLE",
      },
    );
    assert.equal(res.ok, false);

    const files = fs.readdirSync(tmpDir).filter((f) => f.endsWith(".jsonl"));
    assert.equal(files.length, 1);
    const lines = fs
      .readFileSync(path.join(tmpDir, files[0]), "utf8")
      .trim()
      .split("\n");
    assert.equal(lines.length, 1);
    const row = JSON.parse(lines[0]) as Record<string, unknown>;
    assert.equal(row.binding_id, "f6b-corr-001");
    assert.equal(row.consent_id, "scope-corr-001");
    assert.equal(row.seal_verdict_id, "SEAL-corr-001");
    assert.equal(row.receipt_id, "rcpt-corr-001");
  } finally {
    if (prevDir === undefined) delete process.env.ACT_DECISION_EVENT_DIR;
    else process.env.ACT_DECISION_EVENT_DIR = prevDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("FI-010 P1a: canonicalReceiptHash & HMAC signing determinism", () => {
  const payload = {
    binding_id: "f6b-p1a-001",
    seal_verdict_id: "SEAL-p1a-001",
    act_fingerprint: "sha256:abcdef0123456789",
    actor_id: "333-AGI",
    action: "write",
    resource: "repo/file.ts",
    execution_state: "SUCCEEDED",
    receipt_id: "rcpt-001",
    effect_digest: "",
  };
  const h1 = canonicalReceiptHash(payload);
  const h2 = canonicalReceiptHash({ ...payload });
  assert.equal(h1, h2);
  assert.match(h1, /^[0-9a-f]{64}$/);
  const sig = signExecutionReceiptHmac(h1, "test-only-dummy-hmac-key-32-bytes");
  assert.match(sig, /^[0-9a-f]{64}$/);
});

test("FI-010 P1a: commitExecutionReceipt positive & WRITE_FAILED negative paths", async () => {
  const secret = "test-only-dummy-hmac-key-32-bytes";
  const req = {
    binding_id: "f6b-p1a-002",
    seal_verdict_id: "SEAL-p1a-002",
    act_fingerprint: computeActFingerprint("act_v1.dummy.token"),
    actor_id: "333-AGI",
    action: "write",
    resource: "repo/file.ts",
    execution_state: "SUCCEEDED",
    receipt_id: "rcpt-002",
  };

  let capturedBody: Record<string, unknown> = {};
  const okRes = await commitExecutionReceipt(req, {
    sessionSecret: secret,
    fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body || "{}"));
      return new Response(
        JSON.stringify({
          valid: true,
          status: "VERIFIED_SIGNED",
          reason_code: "VERIFIED_SIGNED",
          receipt_sig_status: "VALID",
          attempt_id: "att-123",
          binding_id: "f6b-p1a-002",
          receipt_id: "rcpt-002",
          receipt_hash: capturedBody.receipt_hash,
        }),
        { status: 200 },
      );
    }) as typeof fetch,
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.receipt_status, "VERIFIED_SIGNED");
  assert.equal(okRes.receipt_sig_status, "VALID");
  assert.equal(capturedBody.sig_alg, "hmac-sha256");
  assert.equal(
    capturedBody.signature,
    signExecutionReceiptHmac(String(capturedBody.receipt_hash), secret),
  );

  // HTTP 403 reject -> WRITE_FAILED (never lie VERIFIED)
  const rejRes = await commitExecutionReceipt(req, {
    sessionSecret: secret,
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({ valid: false, status: "REJECT", reason_code: "INVALID_SIGNATURE" }),
        { status: 403 },
      )) as typeof fetch,
  });
  assert.equal(rejRes.ok, false);
  assert.equal(rejRes.receipt_status, "WRITE_FAILED");
  assert.equal(rejRes.receipt_sig_status, "UNVERIFIED");

  // Network throw -> WRITE_FAILED
  const netFailRes = await commitExecutionReceipt(req, {
    sessionSecret: secret,
    fetchImpl: (async () => {
      throw new Error("ECONNREFUSED");
    }) as typeof fetch,
  });
  assert.equal(netFailRes.ok, false);
  assert.equal(netFailRes.receipt_status, "WRITE_FAILED");

  // Missing secret & signature -> WRITE_FAILED locally
  const prevSecret = process.env.ARIFOS_SESSION_SECRET;
  delete process.env.ARIFOS_SESSION_SECRET;
  try {
    const noSecretRes = await commitExecutionReceipt(req);
    assert.equal(noSecretRes.ok, false);
    assert.equal(noSecretRes.receipt_status, "WRITE_FAILED");
  } finally {
    if (prevSecret !== undefined) process.env.ARIFOS_SESSION_SECRET = prevSecret;
  }
});

test("FI-010 P1a: buildFlowReceipt & withFlowReceipt carry signed fields and record WRITE_FAILED on commit failure", async () => {
  const receipt = buildFlowReceipt("forge_filesystem", "333-AGI", "SEAL-s1", 12, false, {
    receipt_id: "rcpt-flow-1",
    binding_id: "f6b-flow-1",
    act_fingerprint: "sha256:0123456789abcdef",
    receipt_hash: "a".repeat(64),
    signature: "b".repeat(64),
    sig_alg: "hmac-sha256",
    receipt_status: "VERIFIED_SIGNED",
  });
  assert.equal(receipt.receipt_id, "rcpt-flow-1");
  assert.equal(receipt.cooling_decision, "None");
  const payload = receipt.payload as Record<string, unknown>;
  assert.equal(payload.binding_id, "f6b-flow-1");
  assert.equal(payload.act_fingerprint, "sha256:0123456789abcdef");
  assert.equal(payload.receipt_hash, "a".repeat(64));
  assert.equal(payload.signature, "b".repeat(64));
  assert.equal(payload.receipt_status, "VERIFIED_SIGNED");

  const capturedIngest: Array<Record<string, unknown> | undefined> = [];
  const wrappedOk = withFlowReceipt(
    "forge_filesystem",
    async () => ({ content: [{ type: "text", text: "ok" }] }),
    {
      sessionSecret: "test-only-dummy-hmac-key-32-bytes",
      commitFn: async (r) => ({
        ok: true,
        receipt_status: "VERIFIED_SIGNED",
        receipt_sig_status: "VALID",
        reason_code: "VERIFIED_SIGNED",
        reason: "ok",
        binding_id: r.binding_id,
        receipt_id: r.receipt_id,
        receipt_hash: r.receipt_hash || "",
      }),
      ingestFn: (_tool, _actor, _sess, _dur, _err, extra) => {
        capturedIngest.push(extra as Record<string, unknown> | undefined);
      },
    },
  );
  await wrappedOk(
    {
      actor_id: "333-AGI",
      session_id: "SEAL-s1",
      f6_binding_id: "f6b-flow-1",
      f6_action: "write",
      f6_resource: "repo/x.ts",
      act: "act_v1.dummy.sig",
    },
    {},
  );
  assert.equal(capturedIngest.length, 1);
  assert.equal(capturedIngest[0]?.receipt_status, "VERIFIED_SIGNED");
  assert.equal(capturedIngest[0]?.binding_id, "f6b-flow-1");
  assert.ok(String(capturedIngest[0]?.signature || "").length === 64);

  // Commit failure -> WRITE_FAILED recorded (never VERIFIED)
  const wrappedFail = withFlowReceipt(
    "forge_filesystem",
    async () => ({ content: [{ type: "text", text: "ok" }] }),
    {
      sessionSecret: "test-only-dummy-hmac-key-32-bytes",
      commitFn: async () => {
        throw new Error("kernel down");
      },
      ingestFn: (_tool, _actor, _sess, _dur, _err, extra) => {
        capturedIngest.push(extra as Record<string, unknown> | undefined);
      },
    },
  );
  await wrappedFail(
    {
      actor_id: "333-AGI",
      session_id: "SEAL-s1",
      f6_binding_id: "f6b-flow-1",
      f6_action: "write",
      f6_resource: "repo/x.ts",
    },
    {},
  );
  assert.equal(capturedIngest.length, 2);
  assert.equal(capturedIngest[1]?.receipt_status, "WRITE_FAILED");
});
