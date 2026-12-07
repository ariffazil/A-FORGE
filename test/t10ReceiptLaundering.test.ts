/**
 * t10ReceiptLaundering.test.ts — T10 "Receipt laundering" conformance (2026-12-08).
 *
 * Threat (APEX Governed-Transition spec T10): a HOLD / failure / partial outcome
 * is recorded as ok:true, the refusal cause is lost, and command success is
 * equated with governance success. Live defect this guards: A-FORGE's invocation
 * telemetry persisted gate denials as verdict:null while ok could stay true.
 *
 * The receipt MUST keep transport outcome and governance verdict separable:
 *     ok / command_success   !=   governance_verdict
 * A non-clearance verdict (HOLD/SABAR/VOID/...) may never yield ok:true or
 * can_claim_success:true. An ordinary runtime error may never be promoted to a
 * constitutional verdict.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildInvocationRecord,
  withInvocationLog,
} from "../src/infrastructure/metrics/invocationLog.js";

function lastRecord(sink: string): Record<string, unknown> {
  const raw = readFileSync(sink, "utf8").trim().split("\n").pop() as string;
  return JSON.parse(raw) as Record<string, unknown>;
}

async function capture(
  makeHandler: () => (a?: unknown) => Promise<unknown>,
): Promise<Record<string, unknown>> {
  const sink = join(mkdtempSync(join(tmpdir(), "t10-")), "inv.jsonl");
  const prev = process.env.AFORGE_INVOCATION_LOG_PATH;
  process.env.AFORGE_INVOCATION_LOG_PATH = sink;
  try {
    await withInvocationLog("forge_shell", makeHandler())({ actor_id: "t10", session_id: "t10" });
    return lastRecord(sink);
  } finally {
    if (prev === undefined) delete process.env.AFORGE_INVOCATION_LOG_PATH;
    else process.env.AFORGE_INVOCATION_LOG_PATH = prev;
  }
}

test("T10-A — a HOLD denial is not laundered as ok:true", async () => {
  const rec = await capture(() => async () => ({
    content: [{ type: "text", text: JSON.stringify({ error: "FQ_GATE", verdict: "HOLD", gate: "FQ" }) }],
    isError: true,
  }));
  assert.equal(rec.verdict, "HOLD");
  assert.equal(rec.gate, "FQ");
  assert.equal(rec.ok, false);
  assert.equal(rec.can_claim_success, false);
  assert.ok(
    typeof rec.refusal_cause === "string" && (rec.refusal_cause as string).length > 0,
    "a refusal without its cause is a fidelity failure",
  );
});

test("T10-B — command success under a non-clearance verdict still cannot claim success", async () => {
  const rec = await capture(() => async () => ({
    content: [{ type: "text", text: JSON.stringify({ verdict: "SABAR", gate: "APA" }) }],
    // no isError: the transport itself stayed "ok"
  }));
  assert.equal(rec.verdict, "SABAR");
  assert.equal(rec.ok, false, "a SABAR verdict must not persist as ok:true");
  assert.equal(rec.can_claim_success, false);
});

test("T10-C — an ordinary runtime error is not promoted to a governance verdict", async () => {
  const rec = await capture(() => async () => ({
    content: [{ type: "text", text: "executor exploded" }],
    isError: true,
  }));
  assert.equal(rec.verdict, null, "an error must never become a constitutional verdict");
  assert.equal(rec.ok, false);
  assert.equal(rec.can_claim_success, false);
  assert.ok(
    typeof rec.refusal_cause === "string" && (rec.refusal_cause as string).length > 0,
    "a failed call must record why it failed",
  );
});

test("T10-D — a caller cannot launder ok:true past a VOID at the record builder", () => {
  const rec = buildInvocationRecord("forge_shell", { ok: true, verdict: "VOID" });
  assert.equal(rec.verdict, "VOID");
  assert.equal(rec.ok, false, "ok:true + VOID must be forced to failure");
  assert.equal(rec.can_claim_success, false);
  assert.ok(typeof rec.refusal_cause === "string" && (rec.refusal_cause as string).length > 0);
});

test("T10-E — transport outcome and governance verdict stay separate fields", async () => {
  const rec = await capture(() => async () => ({
    content: [{ type: "text", text: JSON.stringify({ verdict: "HOLD" }) }],
    isError: true,
  }));
  assert.equal(typeof rec.verdict, "string", "governance field present");
  assert.equal(typeof rec.ok, "boolean", "transport field present");
  assert.equal(rec.governance_verdict, "HOLD");
  assert.notEqual(rec.verdict, rec.ok, "the two fields must not collapse into one value");
});

test("T10-F — a SEAL clearance remains a legitimate success (no over-correction)", async () => {
  const rec = await capture(() => async () => ({
    content: [{ type: "text", text: JSON.stringify({ verdict: "SEAL" }) }],
  }));
  assert.equal(rec.verdict, "SEAL");
  assert.equal(rec.ok, true);
  assert.equal(rec.can_claim_success, true);
  assert.equal(rec.refusal_cause, null);
});