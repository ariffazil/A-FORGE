/**
 * arifFLOW Client — A-FORGE copy of the SEALED bridge client (P1-3).
 *
 * Source of truth: /root/arifFlow/bridge/ts/arifflow-client.ts
 * Copied verbatim 2026-09-09 (P1-5 wiring, F13 "go") so the A-FORGE
 * service is self-contained. Matches the Rust FlowReceipt struct EXACTLY
 * for POST /ingest compatibility.
 *
 * DITEMPA BUKAN DIBERI — receipts are evidence, not decoration.
 */

import { randomUUID } from "node:crypto";

// ── Enums (match Rust receipt.rs exactly — serde variant names) ───────────

export type StepType =
  | 'Execute' | 'Verify' | 'Cool' | 'Seal' | 'Barrier' | 'Merge' | 'Route';

export type EpistemicLabel = 'OBS' | 'DER' | 'INT' | 'SPEC' | 'SEAL';

export type FloorVerdict = 'PASS' | 'CAUTION' | 'HOLD' | 'VOID';

export type CoolingDecision = 'NONE' | 'HOLD' | 'CLAMP' | 'BYPASS';

export type RustStepType = 'Execute' | 'Verify' | 'Cool' | 'Seal' | 'Barrier' | 'Merge' | 'Route';
export type RustEpistemicLabel = 'Observation' | 'Derivation' | 'Interpretation' | 'Specification' | 'Seal';
export type RustFloorVerdict = 'Pass' | 'Caution' | 'Hold' | 'Void';
export type RustCoolingDecision = 'None' | 'Hold' | 'Clamp' | 'Bypass';

export interface TriWitnessVotes {
  human: number;
  ai: number;
  earth: number;
}

/** EXACT match for Rust FlowReceipt struct fields */
export interface FlowReceiptIngest {
  receipt_id: string;
  previous_receipt_hash: string | null;
  created_at: string;
  actor_id: string;
  session_id: string;
  session_token: string | null;
  /** 2026-11-18 (333-AGI, binding-gap item 2): name the organ at the builder —
   *  44,573/54,764 receipts had routed_organ null (54,764-row audit). */
  routed_organ: string | null;
  step_type: RustStepType;
  topology_id: string | null;
  lane_id: number | null;
  step_number: number;
  cost_ns: number;
  preceding_verify_cost_ns: number | null;
  epistemic_label: RustEpistemicLabel;
  floor_verdict: RustFloorVerdict;
  cooling_decision: RustCoolingDecision;
  tri_witness_votes: TriWitnessVotes | null;
  merkle_root: string | null;
  merkle_inclusion_proof: string | null;
  payload: Record<string, unknown> | null;
  /** PHASE3 M3 (2026-11-21): cross-hop trace id (federation-request.v1 trace_id). */
  trace_id?: string | null;
  /** PHASE3 M3: caller-side idempotency key (<mission>:<object>:<attempt>). */
  idempotency_key?: string | null;
}

export interface IngestResponse {
  status: string;
  fq?: {
    quotient: number;
    verdict: string;
    execute_count: number;
    verify_count: number;
  };
  receipts?: number;
  [k: string]: unknown;
}

export interface EmitReceiptParams {
  step_type?: StepType;
  organ?: string;
  actor_id: string;
  session_id: string;
  summary: string;
  epistemic_label?: EpistemicLabel;
  floor_verdict?: FloorVerdict;
  cooling_decision?: CoolingDecision;
  cost_ns?: number;
  preceding_verify_cost_ns?: number;
  parent_receipt_id?: string;
  chain_id?: string;
  lease_id?: string;
  details?: Record<string, unknown>;
  tri_witness_votes?: TriWitnessVotes;
  /** PHASE3 M3: explicit cross-hop trace id; falls back to chain_id. */
  trace_id?: string;
  /** PHASE3 M3: explicit idempotency key; falls back to content-derived
   *  session:step:summary so retried emissions dedup at arifFlow. */
  idempotency_key?: string;
}

export interface HealthResponse {
  status: string;
  fq: {
    quotient: number;
    verdict: string;
    execute_count: number;
    verify_count: number;
  };
  receipts: number;
  uptime_ms: number;
}

// ── Defaults ──────────────────────────────────────────────────────────────
// DEFAULT_TRI_WITNESS = {human:0.42, ai:0.32, earth:0.26} was REMOVED here on
// 2026-10-03 (SCAR-TRI-WITNESS-CONSTANT). It was a fabricated tri-witness
// stamped onto every receipt A-FORGE emitted, because A-FORGE never observes a
// witness. The values are kept in this comment and in the commit message so the
// triple is not silently resurrected by whoever next finds it in old ledger rows
// — 13,863 rows in /var/lib/arifflow/receipts.jsonl still carry it.
// See emitReceipt() for the replacement behaviour.

// ── Client ────────────────────────────────────────────────────────────────

export class ArifFlowClient {
  private baseUrl: string;
  private timeout: number;

  constructor(baseUrl = process.env.ARIFLOW_URL || 'http://127.0.0.1:7073', timeout = 5_000) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.timeout = timeout;
  }

  async health(): Promise<HealthResponse> {
    const res = await fetch(`${this.baseUrl}/health`, {
      signal: AbortSignal.timeout(this.timeout),
    });
    if (!res.ok) throw new Error(`arifFLOW health failed: ${res.status}`);
    return res.json();
  }

  /** POST /ingest — submit a Rust FlowReceipt-compatible JSON */
  async ingest(receipt: FlowReceiptIngest): Promise<IngestResponse> {
    const res = await fetch(`${this.baseUrl}/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(receipt),
      signal: AbortSignal.timeout(this.timeout),
    });
    if (!res.ok) {
      const errBody = await res.text();
      throw new Error(`arifFLOW ingest failed (${res.status}): ${errBody}`);
    }
    return res.json();
  }

  async fq(): Promise<HealthResponse['fq']> {
    const h = await this.health();
    return h.fq;
  }

  async isAlive(): Promise<boolean> {
    try { await this.health(); return true; } catch { return false; }
  }
}

// Singleton
let _client: ArifFlowClient | null = null;
export function getClient(baseUrl?: string): ArifFlowClient {
  if (!_client) _client = new ArifFlowClient(baseUrl);
  return _client;
}

// ── Enum mapping (TS shorthand → Rust serde variant names) ────────────────

const EPISTEMIC_TO_RUST: Record<string, RustEpistemicLabel> = {
  OBS: 'Observation', DER: 'Derivation', INT: 'Interpretation',
  SPEC: 'Specification', SEAL: 'Seal',
};
const FLOOR_TO_RUST: Record<string, RustFloorVerdict> = {
  PASS: 'Pass', CAUTION: 'Caution', HOLD: 'Hold', VOID: 'Void',
};
const COOLING_TO_RUST: Record<string, RustCoolingDecision> = {
  NONE: 'None', HOLD: 'Hold', CLAMP: 'Clamp', BYPASS: 'Bypass',
};

/**
 * Emit a receipt to arifFLOW. Matches Rust FlowReceipt struct exactly.
 * This is the ONE function every organ calls after P1.
 */
export async function emitReceipt(
  params: EmitReceiptParams,
  client?: ArifFlowClient,
): Promise<IngestResponse> {
  const c = client || getClient();

  const payload: Record<string, unknown> = {
    organ: params.organ || 'A-FORGE', summary: params.summary,
  };
  if (params.details) payload.details = params.details;
  if (params.chain_id) payload.chain_id = params.chain_id;
  if (params.lease_id) payload.lease_id = params.lease_id;

  const ingest: FlowReceiptIngest = {
    receipt_id: randomUUID(),
    previous_receipt_hash: params.parent_receipt_id || null,
    created_at: new Date().toISOString(),
    actor_id: params.actor_id,
    session_id: params.session_id,
    // 2026-11-18 (333-AGI, binding-gap item 2 + F13 design correction):
    // session_token was hardcoded null on every A-FORGE receipt (54,764-row
    // audit: A-FORGE 0/6,522). CONTRACT (F13, 2026-11-18): receipts carry a
    // grant REFERENCE — issuer id + scope + verification decision bound to
    // this action — NEVER a raw reusable credential (act_v1 bearer string).
    // Transport does NOT verify: arifFlow is METABOLIZE_ONLY (carries, never
    // judges). A token-shaped string here proves nothing; authority is only
    // established at consumption via kernel arif_verify (token_valid /
    // scope_valid / replay_safe). Null, never fabricated, when absent.
    // 2026-11-18 (F13 "fix all"): raw-credential guard — an act_v1./sk-/ghp_
    // shaped lease is NEVER emitted (arifFlow 422s it at ingest anyway);
    // carry session_grant.grant_ref when the full schema wiring lands.
    session_token: (() => {
      const raw = (params.lease_id || '').trim().replace(/^Bearer\s+/i, '');
      if (raw.startsWith('act_v2.') || raw.startsWith('act_v1.') || raw.startsWith('sk-') || raw.startsWith('ghp_')) {
        return null; // raw credential — never emitted; 422 at ingest regardless
      }
      return raw || null;
    })(),
    routed_organ: params.organ || 'A-FORGE',
    step_type: (params.step_type || 'Execute') as RustStepType,
    topology_id: null, lane_id: null, step_number: 0,
    cost_ns: params.cost_ns || 0,
    preceding_verify_cost_ns: params.preceding_verify_cost_ns || null,
    epistemic_label: EPISTEMIC_TO_RUST[params.epistemic_label || 'OBS'] || 'Observation',
    floor_verdict: FLOOR_TO_RUST[params.floor_verdict || 'PASS'] || 'Pass',
    cooling_decision: COOLING_TO_RUST[params.cooling_decision || 'NONE'] || 'None',
    // SCAR-TRI-WITNESS-CONSTANT (2026-10-03, FI-003): was
    //   params.tri_witness_votes || DEFAULT_TRI_WITNESS
    // with DEFAULT_TRI_WITNESS = {human:0.42, ai:0.32, earth:0.26}. A-FORGE never
    // observes a witness, so the fallback fired on essentially every receipt —
    // 13,863 of 13,864 populated tri_witness_votes tuples in
    // /var/lib/arifflow/receipts.jsonl were byte-identical, one real variation.
    // The same triple is what let arifOS F3 TRI-WITNESS publish 0.9299 on the
    // public observatory, since 3*(0.42*0.99*0.99)**(1/3)/2.40 = 0.929858.
    // A self-stamped witness is not a witness. The local type is
    // `TriWitnessVotes | null` and the Rust field is Option<..>, so null is the
    // honest value: "no witness observed". Downstream must render that as
    // unmeasured, never average it into a score. Callers that DO hold a real
    // witness still pass it and are unaffected.
    tri_witness_votes: params.tri_witness_votes ?? null,
    merkle_root: null, merkle_inclusion_proof: null,
    payload,
    // PHASE3 M3 (2026-11-21, doctrine ARIFOS-AGENTIC-FLOW-DOCTRINE-20261121):
    // cross-hop identity — trace_id carries the federation trace across hops
    // (explicit param > chain_id); idempotency_key defaults to a content-derived
    // session:step:summary key so a retried emission dedups at arifFlow
    // (idempotency.v1-actor-key) instead of minting a duplicate row.
    trace_id: params.trace_id ?? params.chain_id ?? null,
    idempotency_key:
      params.idempotency_key ??
      `${params.session_id}:${params.step_type || 'Execute'}:${params.summary.slice(0, 96)}`,
  };
  return c.ingest(ingest);
}
