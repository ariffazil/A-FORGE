/**
 * A2A v1.0 conformance probe — live proof of the pipe.
 *
 * Four steps, each with a falsifiable pass condition:
 *
 *   0. canonical bytes — the envelope's canonical form, recomputed by THIS
 *      client, must equal the one AAA's own signer signed. That proves the
 *      three implementations agree (gateway JS ≡ AAA Python ≡ client TS).
 *   1. 1.0 verb routing — an unknown task must answer the reserved band with
 *      an ErrorInfo reason, never a transport failure. No side effect.
 *   2. signature acceptance without waking anyone — the gateway checks the
 *      DID signature BEFORE the freshness window, so a refusal AT the
 *      freshness gate proves the signature was accepted; a bad signature
 *      would have answered DID_VERIFY_FAIL / UNAUTHORIZED instead.
 *   3. the real thing — a fresh, signed dispatch. This wakes the target
 *      agent once, and is the only way to observe a minted task + state.
 *
 * The envelopes are pre-signed by AAA's sanctioned signer (auth.gen_did);
 * this process never opens a key store.
 *
 * Run: node dist/src/infrastructure/a2a/probe.js [targetAgent]
 *
 * @module infrastructure/a2a/probe
 */

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { A2AClient, type A2AReceipt } from "./client.js";
import { buildEnvelopeCanonicalBytes, type A2AEnvelope } from "./signing.js";

export interface ProbeStep {
  name: string;
  expect: string;
  pass: boolean;
  receipt?: A2AReceipt;
  detail?: Record<string, unknown>;
}

export interface ProbeResult {
  steps: ProbeStep[];
  pass: boolean;
  actorId: string;
  did: string;
  gateway: string;
}

interface SignedEnvelopeFile {
  fresh?: { envelope: A2AEnvelope; canonical_hex: string };
  stale?: { envelope: A2AEnvelope; canonical_hex: string };
}

const PROBE_TEXT =
  "A2A v1.0 conformance probe from the 333-AGI lane. No constitutional " +
  "judgment, no mutation, no reply required. Acknowledging this one line " +
  "is sufficient.";

export async function runA2AConformanceProbe(options: {
  actorId?: string;
  did?: string;
  target?: string;
  live?: boolean;
  envelopeFile?: string;
} = {}): Promise<ProbeResult> {
  const actorId = options.actorId ?? process.env.A2A_ACTOR_ID ?? "333-AGI";
  const did = options.did ?? process.env.A2A_DID ?? "did:arif:aaa";
  const target = options.target ?? process.env.A2A_PROBE_TARGET ?? "555-ASI";
  const live = options.live ?? process.env.A2A_PROBE_LIVE !== "0";
  const envelopeFile =
    options.envelopeFile ?? process.env.A2A_ENVELOPE_FILE ?? "/tmp/opencode/envelopes.json";

  let signed: SignedEnvelopeFile = {};
  try {
    signed = JSON.parse(readFileSync(envelopeFile, "utf8")) as SignedEnvelopeFile;
  } catch {
    signed = {};
  }

  const steps: ProbeStep[] = [];

  // 0. Canonical-bytes agreement — the client's own canonicalisation must
  //    equal the bytes AAA's signer signed.
  if (signed.fresh) {
    const mine = buildEnvelopeCanonicalBytes(signed.fresh.envelope).toString("hex");
    steps.push({
      name: "canonical bytes: client TS ≡ AAA signer",
      expect: "identical canonical bytes",
      pass: mine === signed.fresh.canonical_hex,
      detail: { client: mine, signer: signed.fresh.canonical_hex },
    });
  }

  const client = new A2AClient({ actorId, did, telemetry: true });

  // 1. 1.0 verb routing, no side effect: an unknown task must answer the
  //    reserved band with an ErrorInfo reason, never a transport failure.
  const unknown = "00000000-0000-4000-8000-000000000000";
  const r1 = await client.getTask(unknown);
  steps.push({
    name: "GetTask(1.0) routing → TASK_NOT_FOUND",
    expect: "errorCode=-32001 reason=TASK_NOT_FOUND",
    pass: r1.errorCode === -32001 && r1.errorReason === "TASK_NOT_FOUND",
    receipt: r1,
  });

  // 1b. Where the pipe stops without a signature — the boundary, named.
  //     This request cannot dispatch: the gateway refuses a missing DID
  //     envelope before the dispatch stage.
  const r1b = await client.sendMessage(target, PROBE_TEXT);
  steps.push({
    name: "SendMessage unsigned → refused at the authority gate",
    expect: "refused with a reason, no task minted",
    pass: r1b.taskId === null && r1b.errorCode !== null,
    receipt: r1b,
  });

  // 2. Signature verification without waking anyone.
  if (signed.stale) {
    const r2 = await client.sendMessage(target, PROBE_TEXT, {
      envelope: signed.stale.envelope,
    });
    steps.push({
      name: "SendMessage(1.0) signed envelope → freshness gate (signature accepted)",
      expect: "refused at freshness, not at DID_VERIFY_FAIL",
      pass:
        !!r2.errorMessage &&
        r2.errorMessage.includes("issued_at") &&
        !r2.errorMessage.includes("DID_VERIFY_FAIL"),
      receipt: r2,
    });
  }

  // 3. The real thing: a fresh, signed dispatch. This wakes the target once.
  if (live && signed.fresh) {
    const r3 = await client.sendMessage(target, PROBE_TEXT, {
      envelope: signed.fresh.envelope,
    });
    steps.push({
      name: "SendMessage(1.0) signed + fresh → task minted",
      expect: "taskId present",
      pass: r3.taskId !== null,
      receipt: r3,
    });
  }

  return {
    steps,
    pass: steps.length > 0 && steps.every((s) => s.pass),
    actorId,
    did,
    gateway: process.env.AAA_A2A_GATEWAY_URL ?? "http://127.0.0.1:3001",
  };
}

async function main(): Promise<void> {
  const target = process.argv[2];
  const result = await runA2AConformanceProbe({ target });
  // Receipt, not narrative: every claim carries its own probe.
  const slim = {
    pass: result.pass,
    actorId: result.actorId,
    did: result.did,
    gateway: result.gateway,
    steps: result.steps.map((s) => ({
      name: s.name,
      expect: s.expect,
      pass: s.pass,
      detail: s.detail,
      receipt: s.receipt
        ? {
            state: s.receipt.state,
            wireMethod: s.receipt.wireMethod,
            grammar: s.receipt.grammar,
            httpStatus: s.receipt.httpStatus,
            taskId: s.receipt.taskId,
            taskState: s.receipt.taskState,
            errorCode: s.receipt.errorCode,
            errorReason: s.receipt.errorReason,
            errorMessage: s.receipt.errorMessage,
            elapsedMs: s.receipt.elapsedMs,
            traceId: s.receipt.traceId,
            spanId: s.receipt.spanId,
            telemetry: s.receipt.telemetry,
          }
        : undefined,
    })),
  };
  console.log(JSON.stringify(slim, null, 2));
  process.exitCode = result.pass ? 0 : 1;
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  void main();
}
