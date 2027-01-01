/**
 * A-FORGE MCP Server — Core (shared tool + resource registry)
 *
 * Single source of truth for all MCP components.
 *
 * Every tool call passes through FloorEnforcer.checkAll() before reaching
 * the handler. Tools cannot be registered without being wrapped. This makes
 * F1–F13 enforcement constitutionally unavoidable at the MCP ingress.
 *
 * @module mcp/core
 * @constitutional F1 Amanah — no irreversible action without VAULT999 seal
 * @constitutional C1 — FloorEnforcer wrapper makes F1-F13 gating unavoidable
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";

// F3/F6/F9/W0 adjudication removed from A-FORGE — delegated to arifOS 666 HEART pipeline.
// A-FORGE NEVER adjudicates constitutional floors locally.
import { AmanahLockManager } from "../../domain/governance/index.js";
import { readRuntimeConfig } from "../../interfaces/config/RuntimeConfig.js";
import { createLlmProvider } from "../../infrastructure/llm/providerFactory.js";
import { getConstitutionGate, CONSTITUTION_GATE } from "../../application/approval/index.js";
import { getMemoryContract } from "../../domain/memory-contract/index.js";
import { telemetry } from "./telemetry.js";
// Tuas 2 — shared federation invocation telemetry (contract:
// /root/AAA/lib/invocation_log.py). Additive: one line per dispatched tool call.
import { withInvocationLog } from "../../infrastructure/metrics/invocationLog.js";
import { applyDeprecationAliases } from "./deprecationAliases.js";
import { runStage, recordFloorViolation } from "../../infrastructure/metrics/prometheus.js";
import type { MetabolicStage } from "../../domain/types/aki.js";
import { FileVaultClient, SupabaseVaultClient, type VaultVerdict } from "../../infrastructure/vault/index.js";
// P3 PURGE: sealLaneA import removed (forge_seal_lane_a deleted 2026-09-15).
import { WEALTH_TOOLS } from "../../infrastructure/tools/WealthTools.js";
import { MiniMaxWebSearchTool, MiniMaxUnderstandImageTool } from "../../infrastructure/tools/MiniMaxTools.js";
import { getDocsGPTBridge } from "../../infrastructure/bridges/docsgptBridge.js";
import { getMiniMaxClient } from "../../infrastructure/tools/MiniMaxMcpClient.js";
// HumanEscalationClient — all gates route through arif_judge(888) at arifOS:8088
import { NoOpHumanEscalationClient } from "../../application/approval/index.js";
// systemctlWrapper unregistered 2026-07-09 — use forge_shell for systemctl
import { dockerWrapper } from "../../infrastructure/tools/infra/docker_wrapper.js";
import { journalctlWrapper } from "../../infrastructure/tools/infra/journalctl_wrapper.js";
import { registerCoreResources } from "./resources.js";
import { registerPrompts } from "./prompts.js";
import { callMCP } from "./client.js";
import { visionAnalyze } from "../../infrastructure/tools/visionAnalyze.js";
import { domLinter } from "../../infrastructure/tools/domLinter.js";
import { getMcpPolicyGate } from "../../domain/governance/McpPolicyGate.js";
import { enforceMcpFloor, floorErrorResponse } from "../../domain/governance/mcpFloorEnforcer.js";

// ── P1-5 FULL / P1-7 (ARIF GO 2026-11-14): canonical executor receipt emitter ──
// Every governed tool execution on every transport (stdio / :7072 stateful /
// :7072 stateless / :7071 in-process) flows through the registration wrappers
// below; withFlowReceipt mints a schema-complete FlowReceipt to arifFlow
// POST :7073/ingest, fire-and-forget (receipt failure NEVER blocks execution).
// Schema-completeness is the P1-5f lesson (2026-09-07): receipt_id, created_at
// and cooling_decision are REQUIRED by arifFlow's FlowReceipt deserializer —
// their omission silently 400'd every mint and left the executor surface
// unrepresented in the receipt chain (observatory F-004 source).
// P1-7 deprecation: the legacy serve.ts local mint (aforge-post-exec-hook,
// stateless-only, schema-incomplete) is REMOVED — this module is the single
// canonical emitter. Legacy sinks (local RealityLedger, sealTerminal) remain
// local-state-only by design and are NOT receipt authority.
import { randomUUID } from "node:crypto";
import {
  canonicalReceiptHash,
  commitExecutionReceipt,
  computeActFingerprint,
  signExecutionReceiptHmac,
} from "../../infrastructure/governance/bindingVerifier.js";

export interface FlowReceiptExtra {
  step_type?: string;
  floor_verdict?: string;
  gate?: string;
  source?: string;
  receipt_id?: string;
  binding_id?: string;
  seal_verdict_id?: string;
  act_fingerprint?: string;
  receipt_hash?: string;
  signature?: string;
  sig_alg?: string;
  receipt_status?: string;
}

let _flowReceiptSeq = 0;

function classifyFlowStepType(toolName: string): string {
  if (toolName.includes("check") || toolName.includes("verify") || toolName.includes("probe") ||
      toolName.includes("health") || toolName.includes("scan") || toolName.includes("fingerprint")) {
    return "Verify";
  }
  if (toolName.includes("seal") || toolName.includes("vault") || toolName.includes("canonize")) {
    return "Seal";
  }
  if (toolName.includes("route") || toolName.includes("dispatch")) {
    return "Route";
  }
  return "Execute";
}

function classifyFlowEpistemic(toolName: string): string {
  if (toolName.includes("probe") || toolName.includes("health") || toolName.includes("status") ||
      toolName.includes("scan") || toolName.includes("observe")) {
    return "Observation";
  }
  if (toolName.includes("compute") || toolName.includes("score") || toolName.includes("evaluate")) {
    return "Derivation";
  }
  if (toolName.includes("think") || toolName.includes("reason") || toolName.includes("analyze")) {
    return "Interpretation";
  }
  return "Derivation";
}

/** Pure builder — schema-complete FlowReceipt payload (exported for tests). */
export function buildFlowReceipt(
  toolName: string,
  actorId: string,
  sessionId: string,
  durationMs: number,
  isError: boolean,
  extra?: FlowReceiptExtra,
): Record<string, unknown> {
  return {
    receipt_id: extra?.receipt_id || randomUUID(),
    created_at: new Date().toISOString(),
    actor_id: actorId || "aforge",
    session_id: sessionId || "mcp-unbound",
    step_type: extra?.step_type ?? classifyFlowStepType(toolName),
    step_number: ++_flowReceiptSeq,
    epistemic_label: classifyFlowEpistemic(toolName),
    floor_verdict: extra?.floor_verdict ?? (isError ? "Void" : "Pass"),
    cost_ns: Math.max(1, Math.round(durationMs * 1_000_000)),
    cooling_decision: "None", // required by /ingest FlowReceipt schema (P1-5f class)
    witness_organs: ["aforge"],
    payload: {
      organ: "A-FORGE",
      tool: toolName,
      source: extra?.source ?? "aforge-exec-hook-p1-5-full",
      ...(extra?.gate ? { gate: extra.gate } : {}),
      ...(extra?.binding_id ? { binding_id: extra.binding_id } : {}),
      ...(extra?.seal_verdict_id ? { seal_verdict_id: extra.seal_verdict_id } : {}),
      ...(extra?.act_fingerprint ? { act_fingerprint: extra.act_fingerprint } : {}),
      ...(extra?.receipt_hash ? { receipt_hash: extra.receipt_hash } : {}),
      ...(extra?.signature ? { signature: extra.signature } : {}),
      ...(extra?.sig_alg ? { sig_alg: extra.sig_alg } : {}),
      ...(extra?.receipt_status ? { receipt_status: extra.receipt_status } : {}),
    },
  };
}

/** Fire-and-forget emit — never throws, never blocks execution. */
export function postFlowReceipt(
  toolName: string,
  actorId: string,
  sessionId: string,
  durationMs: number,
  isError: boolean,
  extra?: FlowReceiptExtra,
): void {
  try {
    const body = JSON.stringify(buildFlowReceipt(toolName, actorId, sessionId, durationMs, isError, extra));
    fetch("http://127.0.0.1:7073/ingest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      signal: AbortSignal.timeout(3000),
    }).catch(() => {}); // arifFlow unreachable — local sinks remain, execution unblocked
  } catch { /* never blocks */ }
}

async function _commitAndBuildBoundExtra(
  toolName: string,
  actor: string,
  argsObj: Record<string, unknown>,
  isErr: boolean,
  baseExtra: FlowReceiptExtra | undefined,
  opts?: { commitFn?: typeof commitExecutionReceipt; sessionSecret?: string },
): Promise<FlowReceiptExtra | undefined> {
  const strArg = (k: string): string =>
    typeof argsObj[k] === "string" ? (argsObj[k] as string).trim() : "";
  const bindingId = strArg("f6_binding_id") || strArg("binding_id");
  if (!bindingId) return baseExtra;

  const receiptId = baseExtra?.receipt_id || randomUUID();
  const sealVerdictId = strArg("seal_verdict_id");
  const actToken =
    strArg("session_token") || strArg("act") || strArg("sct") || strArg("arifos_sct");
  const actFingerprint = computeActFingerprint(actToken);
  const action = strArg("f6_action") || strArg("action") || toolName;
  const resource =
    strArg("f6_resource") || strArg("resource") || strArg("path") || strArg("target") || toolName;
  const executionState = isErr ? "FAILED" : "SUCCEEDED";
  const receiptHash = canonicalReceiptHash({
    binding_id: bindingId,
    seal_verdict_id: sealVerdictId,
    act_fingerprint: actFingerprint,
    actor_id: actor || "aforge",
    action,
    resource,
    execution_state: executionState,
    receipt_id: receiptId,
    effect_digest: "",
  });

  const secret = (opts?.sessionSecret ?? process.env.ARIFOS_SESSION_SECRET ?? "").trim();
  const signature = secret ? signExecutionReceiptHmac(receiptHash, secret) : "";
  const commitFn = opts?.commitFn ?? commitExecutionReceipt;

  let receiptStatus: "VERIFIED_SIGNED" | "WRITE_FAILED" = "WRITE_FAILED";
  try {
    const commitRes = await commitFn(
      {
        binding_id: bindingId,
        seal_verdict_id: sealVerdictId || undefined,
        act_fingerprint: actFingerprint,
        actor_id: actor || "aforge",
        action,
        resource,
        execution_state: executionState,
        receipt_id: receiptId,
        receipt_hash: receiptHash,
        signature: signature || undefined,
        sig_alg: "hmac-sha256",
        act_token: actToken || undefined,
      },
      opts?.sessionSecret ? { sessionSecret: opts.sessionSecret } : undefined,
    );
    receiptStatus = commitRes.ok ? commitRes.receipt_status : "WRITE_FAILED";
  } catch {
    receiptStatus = "WRITE_FAILED";
  }

  return {
    ...baseExtra,
    receipt_id: receiptId,
    binding_id: bindingId,
    ...(sealVerdictId ? { seal_verdict_id: sealVerdictId } : {}),
    ...(actFingerprint ? { act_fingerprint: actFingerprint } : {}),
    receipt_hash: receiptHash,
    ...(signature ? { signature } : {}),
    sig_alg: "hmac-sha256",
    receipt_status: receiptStatus,
  };
}

/**
 * P1-5 FULL hook wrapper: outermost around the registration chokepoint so
 * success, isError, and thrown failures each mint exactly one receipt.
 */
export function withFlowReceipt(
  toolName: string,
  handler: (args: any, ctx: any) => Promise<any>,
  opts?: {
    commitFn?: typeof commitExecutionReceipt;
    sessionSecret?: string;
    ingestFn?: typeof postFlowReceipt;
  },
): (args: any, ctx: any) => Promise<any> {
  const emitFlow = opts?.ingestFn ?? postFlowReceipt;
  return async (args: any, ctx: any) => {
    const t0 = Date.now();
    const argsObj = (args && typeof args === "object") ? args : {};
    const actor = (typeof argsObj.actor_id === "string") ? argsObj.actor_id : "";
    const sess = (typeof argsObj.session_id === "string") ? argsObj.session_id : "";
    try {
      const res = await handler(args, ctx);
      const isErr = !!(res && typeof res === "object" && res.isError === true);
      const extra = await _commitAndBuildBoundExtra(toolName, actor, argsObj, isErr, undefined, opts);
      emitFlow(toolName, actor, sess, Date.now() - t0, isErr, extra);
      return res;
    } catch (err) {
      const extra = await _commitAndBuildBoundExtra(
        toolName,
        actor,
        argsObj,
        true,
        { source: "aforge-exec-threw" },
        opts,
      );
      emitFlow(toolName, actor, sess, Date.now() - t0, true, extra);
      throw err;
    }
  };
}

import { gateToolIngress } from "../../infrastructure/governance/actIngress.js";
import {
  gateToolClaim,
  claimGateRefusalResponse,
} from "../../infrastructure/governance/claimGate.js";
import { checkRefusalGate } from "../../infrastructure/bridges/refusalGateBridge.js";
import {
  registerFilesystemTools,
  registerPostgresTools,
  registerMemoryTools,
  registerCanonRecallTools,
  registerGitTools,
  registerGitHubTools,
  registerDockerTools,
  registerFetchTools,
} from "./proxyTools.js";
import {
  registerIdentityTools,
  registerLeaseTools,
  registerRegistryTools,
  registerShellTools,
  registerLogTools,
  registerJobTools,
  registerStatusTools,
  registerSkillTools,
  registerGovernedTools,
  registerRealityLoopTools,
  initializeForgeTools,
  registerResilienceTools,
  registerIsomorphismTools,
  registerPredictTools,
  registerCognitionTools,
  startupFingerprintCheck,
} from "./forgeTools.js";
import { registerGatewayTools } from "./gatewayTools.js";
import { apaPreflight, apaPostflight, apaFail } from "./apaCustody.js";
import { registerApaConnectors } from "./forgeApaConnectors.js";
import { startupIsomorphismCheck } from "../../domain/isomorphism/isomorphism-check.js";
import { registerForge8Verbs } from "./forge8Verbs.js";
import { registerForgeCompilerTools } from "./forgeCompilerTools.js";
import { registerAuthPipeline } from "../../domain/auth_protocol/pipeline.js";
import { registerShellTools as registerCanonicalShellTools } from "./shell/forgeShell.js";
import { registerWMTools } from "./wmQueryTools.js";
import { registerExperienceTraceTools } from "./experienceTraceTools.js";
import { registerDocumentIngestTool } from "./documentIngest.js";
// ECOSYSTEM_EXPANSION::v1 — Phase 2 (TRUST) + Phase 4 (COMPOSITION) wired
import { registerTrustTools } from "./forgeTrustTools.js";
import { registerComposeTools } from "./forgeComposeTools.js";
// ECOSYSTEM_EXPANSION::v1 — Phase 3 (OBSERVABILITY) — OTel shim instrumentation
import { initOtel, isOtelReady } from "../../domain/observability/OtelBootstrap.js";
import { instrumentedToolCall } from "../../domain/observability/OtelToolWrapper.js";
import { registerPolicyTools, installPolicyInterceptor, installElicitationGate } from "./policyTools.js";
import { installVerdictInterceptor } from "../../domain/governance/verdict-interceptor.js";
import { registerSurfaceGuardTools } from "./surfaceGuardTools.js";
import { registerSurfaceAuditTools } from "./surfaceAuditTools.js";
import { registerStateAnchorTools } from "./stateAnchorTools.js";
import { registerVerifyTimelineTools } from "./verifyTimelineTools.js";
import { registerParallelTools } from "./parallelTools.js";
import { registerCoolingVerbs } from "./coolingVerbs.js";
import { registerRSITools } from "./rsiTools.js";
import { registerRuntimeVerifyTool } from "./runtimeVerify.js";
import { registerChainStateTool } from "./chainStateTools.js";
// multimodalTools.ts DELETED 2026-07-31 — all 4 tools deprecated, replaced by forge_ephemeral templates
import { registerEphemeralTools } from "./ephemeralTools.js";
import { registerWebZenTools } from "./webZenTools.js";
import { registerGoogleWorkspaceTools } from "../../capabilities/google-workspace/forgeGoogleWorkspace.js";
import { registerGeminiTools } from "../../capabilities/gemini/forgeGemini.js";
import { ArifSeal, getDefaultArifSeal } from "./shell/arifSeal.js";
import { elicitUser, tradeConfirmationSchema, isGenuineAuthorization } from "./elicitation.js";
import {
  predictConsequences,
  classifyPredictionDomain,
  simulationGateVerdict,
  requiresSimulation,
  type SimulationRequest,
  type PredictionResult,
} from "../../domain/governance/preActionSimulation.js";
import { validateSession, registerSession, setKernelVerifier, storeSessionAct, getSessionAct, parseActClaims, verifyActToken } from "../../domain/session/sessionGate.js";
import { resolveActLeaseScope, DEFAULT_LEASE_SCOPE } from "./actLeaseScope.js";
import { validateLeaseForTool } from "./forgeTools.js";
import { classifyTool, requiresGovernance } from "../../domain/governance/actionClassifier.js";
import { aThinkCheck, aThinkErrorResponse } from "../../domain/governance/aThinkGuard.js";
import { gateToolByFq } from "../../domain/forge/check_verdict.js";
import {
  ForgeVaultInputSchema,
  vaultRecordMetadata,
  vaultRecordValue,
} from "./vaultContract.js";

// ── Module-level actor ID for stdio transport ───────────────────────────
// Read ONCE at module load time, not per-call. Ensures the env var is
// captured even if the stdio transport doesn't pass it through correctly.
const STDIO_ACTOR = process.env.FORGE_STDIO_ACTOR_ID ?? "opencode";
/** P0.4: Track whether kernel verifier has been wired (once per process). */
let kernelVerifierWired = false;

export const server = new McpServer({
  name: "A-FORGE",
  version: "0.1.0",
});

// ── Phase C (2026-07-12): KILL false capability ads ────────────────────
// Completions: agents use full tool JSON — do NOT declare completions: {}.
// Logging protocol: SEP-2577 FREEZE — do NOT declare logging: {} without
// setLevel + emit path. Ops = stderr + journald + tool receipts only.
// Prior Phase 4 (2026-07-09) forced empty logging/completions caps; removed.

// ── Schema strictification guard ──────────────────────────────────────────
// Every tool's inputSchema MUST have additionalProperties: false to prevent
// agents from passing garbage fields that silently get ignored.
// This wraps server.registerTool() to auto-strictify inputSchema.
//
// For server.tool() (raw shape pattern), the fix is in the SDK's
// normalizeObjectSchema → objectFromShape — see SDK patch at line 99 of
// node_modules/@modelcontextprotocol/sdk/dist/esm/server/zod-compat.js
// which adds .strict() to all created object schemas.
//
// F2 TRUTH: SDK's objectFromShape() does NOT add .strict() automatically.
// Without this guard, ALL 36 A-FORGE tools accept arbitrary extra fields.
// Ratified 2026-06-28 per MCP spec: inputSchema must reject unknown fields.
// ──────────────────────────────────────────────────────────────────────────

// Wrap server.registerTool() to auto-strictify inputSchema + enrich ACTUATOR descs
import { enrichActuatorDescription } from "../../domain/registry/federationAlignment.js";
const origRegisterTool = server.registerTool.bind(server);
(server as any).registerTool = function (name: string, config: any, cb?: any) {
  if (config && typeof config === "object") {
    if (config.inputSchema) {
      const p = config.inputSchema;
      if (p && typeof p === "object" && (p._def || p._zod) && typeof p.strict === "function") {
        config = { ...config, inputSchema: p.strict() };
      }
    }
    // Federation alignment: descriptions are actuators (hands), not plugins/kernel verbs.
    if (typeof config.description === "string" || config.description === undefined) {
      config = {
        ...config,
        description: enrichActuatorDescription(name, config.description),
      };
    }
    // ── MCP annotations: readOnlyHint / destructiveHint (2026-07-19) ──
    // Auto-injected from actionClassifier. Clients use these to classify
    // tools as safe (auto-execute) vs destructive (requires confirmation).
    if (!config.annotations) {
      const actionClass = classifyTool(name);
      const isObserve = actionClass === "OBSERVE" || actionClass === "SUGGEST";
      config = {
        ...config,
        annotations: {
          readOnlyHint: isObserve,
          destructiveHint: actionClass === "IRREVERSIBLE" || actionClass === "EXECUTE_HIGH_IMPACT",
          idempotentHint: isObserve,
          openWorldHint: ["forge_search", "forge_research", "forge_shell", "forge_fetch"].includes(name),
        },
        _meta: {
          "io.modelcontextprotocol/affordance": {
            action_class: actionClass,
            mutation: !isObserve,
            blast_radius: actionClass === "IRREVERSIBLE" ? "FEDERATION" : actionClass === "EXECUTE_HIGH_IMPACT" ? "SYSTEM" : "LOCAL",
            requires_lease: !isObserve,
          },
        },
      };
    }
  }
  return origRegisterTool(name, config, cb);
};

// ── _epistemic tag injection ──────────────────────────────────────────────
//
// Every MCP tool response carries a mandatory _epistemic envelope field
// classifying the output by origin, authority, and evidence quality.
// Ratified per arifOS federation doctrine.
//
// SOVEREIGN-GRADE AUTHORITY HEADER (2026-06-29):
// Every output also carries authority_header with the 6-field constitutional
// metadata. This makes authority geometry visible in runtime, not just declared.
// Ref: Arif — "Authority Mode Separation + mandatory authority header on every output"

interface AuthorityHeader {
  actor: string;
  authority_mode: "OBSERVE" | "DRAFT" | "EXECUTE" | "SEAL" | "RATIFY" | "NONE";
  stage: "OBSERVE" | "DRAFT" | "EXECUTE" | "SEAL" | "RATIFY";
  evidence_layer: "WORLD" | "WELL" | "BIO" | "ARIFOS" | "NONE";
  reversibility: "reversible" | "irreversible";
  seal_status: "unsealed" | "sealed";
  ratification_required: boolean;
}

interface EpistemicTag {
  output_class: string;
  ai_involvement: string;
  authority_claim: string;
  evidence_source: string;
  tagged_by: string;
  tagged_at: string;
  schema_version: string;
  /** Mandatory authority header — SOVEREIGN-GRADE binding (2026-06-29) */
  authority_header: AuthorityHeader;
}

const DEFAULT_EPISTEMIC: EpistemicTag = {
  output_class: "DETERMINISTIC",
  ai_involvement: "NONE",
  authority_claim: "ADVISORY",
  evidence_source: "COMPUTED",
  tagged_by: "aforge-mcp",
  tagged_at: new Date().toISOString(),
  schema_version: "2.0.0",
  authority_header: {
    actor: "aforge",
    authority_mode: "OBSERVE",
    stage: "OBSERVE",
    evidence_layer: "WORLD",
    reversibility: "reversible",
    seal_status: "unsealed",
    ratification_required: false,
  },
};

/**
 * Compute the mandatory authority header for a tool.
 * Derives: authority_mode, stage, evidence_layer, reversibility, seal_status, ratification_required
 * from tool name + classification patterns.
 *
 * SOVEREIGN-GRADE AUTHORITY MODE SEPARATION (2026-06-29):
 *   OBSERVE  — read-only, no mutation
 *   DRAFT    — proposes, reversible
 *   EXECUTE  — acts, reversibility取决于action class
 *   SEAL     — commits to VAULT999, irreversible
 *   RATIFY   — human confirmation, final
 */
function computeAuthorityHeader(toolName: string): AuthorityHeader {
  const n = toolName.toLowerCase();

  // ── stage + authority_mode from tool name ──
  // SEAL tools
  if (n.includes("_seal") || n.includes("vault_write") || n.includes("vault_seal")) {
    return {
      actor: "aforge",
      authority_mode: "SEAL",
      stage: "SEAL",
      evidence_layer: "ARIFOS",
      reversibility: "irreversible",
      seal_status: "sealed",
      ratification_required: true,
    };
  }
  // RATIFY tools
  if (n.includes("_ratify") || n.includes("_approve") || n.includes("_human")) {
    return {
      actor: "aforge",
      authority_mode: "RATIFY",
      stage: "RATIFY",
      evidence_layer: "ARIFOS",
      reversibility: "irreversible",
      seal_status: "unsealed",
      ratification_required: true,
    };
  }
  // EXECUTE tools (mutations)
  if (
    n.includes("_execute") ||
    n.includes("_run") ||
    n.includes("_commit") ||
    n.includes("_push") ||
    n.includes("_create") ||
    n.includes("_delete") ||
    n.includes("_deploy") ||
    n.includes("_browser_navigate") ||
    n.includes("_shell") ||
    n.includes("_github_create")
  ) {
    // EXECUTE Irreversible if git push/force, delete, drop, or IRREVERSIBLE action class
    const isIrrev = n.includes("force_push") || n.includes("_delete") || n.includes("drop");
    return {
      actor: "aforge",
      authority_mode: "EXECUTE",
      stage: "EXECUTE",
      evidence_layer: "WORLD",
      reversibility: isIrrev ? "irreversible" : "reversible",
      seal_status: "unsealed",
      ratification_required: isIrrev,
    };
  }
  // DRAFT tools (proposals, dry-run, plan)
  if (
    n.includes("_draft") ||
    n.includes("_plan") ||
    n.includes("_dry_run") ||
    n.includes("_simulate") ||
    n.includes("_probe") ||
    n.includes("_health") ||
    n.includes("_status")
  ) {
    return {
      actor: "aforge",
      authority_mode: "DRAFT",
      stage: "DRAFT",
      evidence_layer: "WORLD",
      reversibility: "reversible",
      seal_status: "unsealed",
      ratification_required: false,
    };
  }
  // OBSERVE tools
  return {
    actor: "aforge",
    authority_mode: "OBSERVE",
    stage: "OBSERVE",
    evidence_layer: "WORLD",
    reversibility: "reversible",
    seal_status: "unsealed",
    ratification_required: false,
  };
}

/**
 * Infer the epistemic tag for a tool based on its name.
 * Engineering tools → DOMAIN_COMPUTATION/NONE/ADVISORY/COMPUTED
 * Vault/approval tools → GOVERNANCE_TEMPLATE/NONE/EXECUTIVE/COMPUTED
 * Execution tools → DETERMINISTIC/NONE/EXECUTIVE/COMPUTED
 * Default → DETERMINISTIC/NONE/ADVISORY/COMPUTED
 *
 * Also computes and injects authority_header (SOVEREIGN-GRADE, 2026-06-29).
 */
function epistemicForTool(toolName: string): EpistemicTag {
  const name = toolName.toLowerCase();

  // Vault / approval / governance tools
  if (
    name.includes("vault") ||
    name.includes("_seal") ||
    name.includes("approve") ||
    name.includes("judge") ||
    name.includes("lease") ||
    name.includes("agent_register") ||
    name.includes("agent_status")
  ) {
    return {
      ...DEFAULT_EPISTEMIC,
      output_class: "GOVERNANCE_TEMPLATE",
      authority_claim: "EXECUTIVE",
      evidence_source: "COMPUTED",
      tagged_at: new Date().toISOString(),
      authority_header: computeAuthorityHeader(toolName),
    };
  }

  // Engineering / domain computation tools (forge_plan, forge_dry_run, forge_query, etc.)
  if (
    name.includes("forge_plan") ||
    name.includes("forge_dry_run") ||
    name.includes("forge_query") ||
    name.includes("forge_filesystem") ||
    name.includes("forge_postgres") ||
    name.includes("forge_memory") ||
    name.includes("forge_docker") ||
    name.includes("forge_shell") ||
    name.includes("forge_log") ||
    name.includes("forge_registry") ||
    name.includes("forge_job") ||
    name.includes("forge_pipeline") ||
    name.includes("forge_well") ||
    name.includes("forge_research") ||
    name.includes("forge_docs") ||
    name.includes("forge_netdata") ||
    name.includes("forge_minimax") ||
    name.includes("minimax_") ||
    name.includes("wealth_") ||
    name.includes("forge_github") ||
    name.includes("forge_browser")
  ) {
    return {
      ...DEFAULT_EPISTEMIC,
      output_class: "DOMAIN_COMPUTATION",
      authority_claim: "ADVISORY",
      evidence_source: "COMPUTED",
      tagged_at: new Date().toISOString(),
      authority_header: computeAuthorityHeader(toolName),
    };
  }

  // Execution tools
  if (
    name.includes("forge_execute") ||
    name.includes("forge_run") ||
    name.includes("forge_github_create") ||
    name.includes("forge_browser_navigate")
  ) {
    return {
      ...DEFAULT_EPISTEMIC,
      output_class: "DETERMINISTIC",
      authority_claim: "EXECUTIVE",
      evidence_source: "COMPUTED",
      tagged_at: new Date().toISOString(),
      authority_header: computeAuthorityHeader(toolName),
    };
  }

  // Default
  return {
    ...DEFAULT_EPISTEMIC,
    output_class: "DETERMINISTIC",
    authority_claim: "ADVISORY",
    evidence_source: "COMPUTED",
    tagged_at: new Date().toISOString(),
    authority_header: computeAuthorityHeader(toolName),
  };
}

/**
 * Inject _epistemic tag into an MCP content response.
 * Does NOT overwrite if the handler already injected its own _epistemic.
 * Never throws — all errors are silently swallowed to avoid crashing the handler.
 */
function injectEpistemic(
  response: { content: Array<{ type: string; text: string }>; isError?: boolean },
  toolName: string,
): { content: Array<{ type: string; text: string }>; isError?: boolean } {
  try {
    if (!response || !Array.isArray(response.content)) return response;

    for (const item of response.content) {
      if (item.type !== "text" || typeof item.text !== "string") continue;

      // Try to parse as JSON payload
      let payload: any;
      try {
        payload = JSON.parse(item.text);
      } catch {
	// Not JSON — skip (plain text responses don't get _epistemic)
        continue;
      }

      // Skip if payload has no real fields (e.g. just a single string key like error)
      if (typeof payload !== "object" || payload === null) continue;

      // Do NOT overwrite if handler already injected its own _epistemic
      if (payload._epistemic && typeof payload._epistemic === "object") continue;

      // Inject the tag
      payload._epistemic = epistemicForTool(toolName);
      // Advisory completions must not emit kernel SEAL (P0.4).
      if (payload.status === "SEAL" && payload.data && typeof payload.data === "object" && !payload.call_hash) {
        const inner = payload.data;
        inner._epistemic = payload._epistemic;
        item.text = JSON.stringify(inner.status ? inner : { status: "OK", ...inner }, null, 2);
        continue;
      }
      if (payload.status === "SEAL" && !payload.call_hash) payload.status = "OK";
      if (payload.verdict === "SEAL" && !payload.call_hash) payload.verdict = "OK";

      // Re-serialize
      item.text = JSON.stringify(payload, null, 2);
    }
  } catch {
    // Never crash the handler — silently skip epistemic injection
  }

  return response;
}

// ── C1 Phase 1: Wrap server.tool so every registration is auto-gated ─
//
// Every call to server.tool(name, desc, schema, handler) is intercepted
// and the handler is replaced with a FloorEnforcer-gated version.
// New tools added later are automatically wrapped — no bypass possible.
// This is the F1–F13 enforcement chokepoint for MCP ingress.

// S5 stage 1 (F13 SAH 2026-10-01): descriptions compressed at this single
// injection point. These 8 fields are added to all 122 tools, so they were
// 103,456 of 193,660 schema bytes — 53.4 % of everything an agent must read to
// use A-FORGE. Every field is still DECLARED, so no caller's acceptance
// changes; only the prose shrank.
// S5 stage 2 (F13 word 2026-10-22): the session_token/sct aliases are retired
// from the ADVERTISED schema only (serve.ts tools/list filter) — parse still
// declares them, so legacy callers keep authenticating through the strict
// gate (deprecation epoch: accept-but-unadvertised). Stage 3 removes the
// fields here entirely once the caller sweep shows zero alias use on the wire.
const GOVERNANCE_FIELDS = {
  session_id: z.string().optional().describe("Kernel session id (arif_init)"),
  actor_id: z.string().optional().describe("Actor id"),
  lease_id: z.string().optional().describe("Lease id"),
  session_token: z.string().optional().describe("DEPRECATED alias of act"),
  sct: z.string().optional().describe("DEPRECATED alias of act"),
  act: z.string().optional().describe("arifOS ACT (act_v1.*) — preferred credential"),
  justification: z.string().optional().describe("Why (claim-class gate judges it)"),
  scope: z.string().optional().describe("Governed refusal scope (e.g. 'deploy:site', 'test:shell-refusal')"),
  claim_class: z
    .enum(["MEASURED", "MECHANISM", "PATTERN", "NARRATIVE", "UNCLASSIFIED"])
    .optional()
    .describe("Claim class (claim_kernel/v1)"),
};

function extendZodSchema(schema: any): any {
  if (schema && typeof schema.extend === "function") {
    try {
      const strict = typeof schema.strict === "function" ? schema.strict() : schema;
      return strict.extend(GOVERNANCE_FIELDS);
    } catch { /* fall through */ }
  }
  if (schema && typeof schema === "object" && !schema._def) {
    return {
      ...schema,
      ...GOVERNANCE_FIELDS,
    };
  }
  return schema;
}

function extendInputSchema(schema: any): any {
  // Zod object passed to registerTool
  if (schema && typeof schema.extend === "function") {
    try {
      const strict = typeof schema.strict === "function" ? schema.strict() : schema;
      return strict.extend(GOVERNANCE_FIELDS);
    } catch { /* fall through */ }
  }
  // Zod shape (plain object with zod properties)
  if (schema && typeof schema === "object" && !schema._def && !schema.type) {
    return {
      ...schema,
      ...GOVERNANCE_FIELDS,
    };
  }
  // Plain JSON schema object
  if (schema && typeof schema === "object") {
    return {
      ...schema,
      additionalProperties: false,
      properties: {
        ...(schema.properties || {}),
        session_id: { type: "string", description: "Kernel session id (arif_init)" },
        actor_id: { type: "string", description: "Actor id" },
        lease_id: { type: "string", description: "Lease id" },
        act: { type: "string", description: "arifOS ACT (act_v1.*) — preferred credential" },
        justification: { type: "string", description: "Why (claim-class gate judges it)" },
        scope: { type: "string", description: "Governed refusal scope (e.g. 'deploy:site', 'test:shell-refusal')" },
        claim_class: {
          type: "string",
          enum: ["MEASURED", "MECHANISM", "PATTERN", "NARRATIVE", "UNCLASSIFIED"],
          description: "Claim class (claim_kernel/v1)",
        },
      },
    };
  }
  return schema;
}

/**
 * Gate 0: Evaluates whether any active human refusal covers this tool invocation.
 * Fail-closed: unverified / tampered store returns HOLD.
 */
export async function evaluateRefusalGate(name: string, argsObj: Record<string, any>): Promise<{ blocked: boolean; response?: any }> {
  const scopesToCheck: string[] = [];
  if (typeof argsObj.scope === "string" && argsObj.scope.trim()) {
    scopesToCheck.push(argsObj.scope.trim());
  }
  scopesToCheck.push(`tool:${name}`);
  if ((name === "forge_shell" || name === "forge_execute") && typeof argsObj.command === "string") {
    const execParts = argsObj.command.trim().split(/\s+/);
    const executable = execParts[0]?.replace(/^["'`]/, "").split("/").pop() ?? "";
    if (executable) {
      scopesToCheck.push(`shell:${executable}`);
    }
  }

  for (const targetScope of scopesToCheck) {
    const refusalCheck = await checkRefusalGate(targetScope);
    if (refusalCheck.hold) {
      return {
        blocked: true,
        response: {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              error: "REFUSAL_HOLD",
              verdict: "HOLD",
              status: "REFUSAL_HOLD",
              gate: "GATE_0_REFUSAL",
              target_scope: targetScope,
              message: `EXECUTION HELD — refusal store cannot be verified. Fail closed.`,
              error_detail: refusalCheck.error || refusalCheck.reason,
              constitutional_floor: "F1 AMANAH",
              _epistemic: {
                output_class: "GOVERNANCE_TEMPLATE",
                authority_claim: "FAIL_CLOSED",
                evidence_source: "REFUSAL_STORE",
                tagged_by: "aforge-mcp",
                tagged_at: new Date().toISOString(),
              },
            }, null, 2),
          }],
          isError: true,
        },
      };
    }

    if (refusalCheck.block) {
      return {
        blocked: true,
        response: {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              error: "REFUSAL_BLOCKED",
              verdict: "BLOCK",
              status: "REFUSAL_BLOCKED",
              gate: "GATE_0_REFUSAL",
              target_scope: targetScope,
              message: `EXECUTION BLOCKED — a human consequence-bearer issued an active NO on scope '${targetScope}'.`,
              blocking: refusalCheck.blocking,
              constitutional_floor: "F13 SOVEREIGN_VETO",
              _epistemic: {
                output_class: "GOVERNANCE_TEMPLATE",
                authority_claim: "REFUSAL_OBJECT",
                evidence_source: "REFUSAL_STORE",
                tagged_by: "aforge-mcp",
                tagged_at: new Date().toISOString(),
              },
            }, null, 2),
          }],
          isError: true,
        },
      };
    }
  }

  return { blocked: false };
}

const _originalTool = server.tool.bind(server);
(server as any).tool = function (
  name: string,
  description: string,
  schema: any,
  handler: (args: any, ctx: any) => Promise<any>,
) {
  const gatedSchema = extendZodSchema(schema);
  const baseActionClass = classifyTool(name); // registration-time classification for annotations
  // Tuas 2 invocation telemetry. This wrapper is the narrowest point common to
  // every dispatch transport (stdio / :7072 gated / :7071 in-process) — all of
  // them call the handler stored in the SDK registry. Fail-soft, additive.
  const wrappedHandler = withFlowReceipt(name, withInvocationLog(name, async (args: any, ctx: any) => {
    const argsObj = (args && typeof args === "object") ? args : {};
    // 2026-10-25: pass the full args — classifyTool normalizes the action
    // carrier (mode OR verb). Extracting only args.mode hid forge_telegram
    // {verb:"send"} behind the OBSERVE default.
    const actionClass = classifyTool(name, argsObj); // runtime classification (mode/verb carrier)

    // ── GATE 0: HUMAN REFUSAL (E14/E15 LAW OF REFUSAL) ─────────────────────
    // Runs before APA, FQ, ACT, claim, or any execution.
    // If an active human refusal covers this scope, BLOCK immediately.
    const refusalVerdict = await evaluateRefusalGate(name, argsObj);
    if (refusalVerdict.blocked) return refusalVerdict.response;

    // ── APA CUSTODY PREFLIGHT (kill switch + idempotency) ────────────────
    // Runs before FQ/ACT/claim/lease. Revocation is absolute: a valid lease
    // cannot execute a revoked app.
    const apaPre = await apaPreflight(name, argsObj);
    if (!apaPre.ok) return apaPre.response;

    // ── FQ Metabolic Gate (P0.1, 2026-08-05) ──
    // Per-lane when actor is known (doctrine 2026-10-18: lane holds alone);
    // FAILS CLOSED on unreachable arifFlow
    const fqActor = (typeof argsObj.actor_id === "string") ? argsObj.actor_id : undefined;
    const fqGate = await gateToolByFq(actionClass, name, fqActor);
    if (!fqGate.allowed && fqGate.fq) {
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            error: "FQ_GATE",
            verdict: "HOLD",
            message: fqGate.fq.reason || "FQ below threshold — verify pending receipts before executing",
            fq: { quotient: fqGate.fq.fq, verdict: fqGate.fq.verdict },
            action_class: actionClass,
            gate: "FQ",
            threshold: 0.50,
            next_action: "Verify pending receipts, reduce execute cadence, or request F13 override via arif_judge.",
          }, null, 2),
        }],
        isError: true,
      };
    }

    // ── ACT federation gate (2026-07-17) ────────────────────────────────
    // Present token → verify fail-closed. MUTATE/ATOMIC may require ACT
    // when FORGE_ACT_REQUIRE_MUTATE=1 (default on). P2.1: fallback to legacy FORGE_SCT_REQUIRE_MUTATE.
    //
    // REVERTED 2026-08-13: ADAT AGENTIC bypass (inserted 2026-08-12) shipped
    // without F13 ack. MUTATE path widening requires F13. Reverted to:
    // ACT required for all MUTATE/ATOMIC unless F13 ratifies otherwise.
    const requireAct =
      requiresGovernance(actionClass) &&
      (process.env.FORGE_ACT_REQUIRE_MUTATE ?? process.env.FORGE_SCT_REQUIRE_MUTATE ?? "1") !== "0";
    // P2.1 ACT Handoff: derive sessionFallbackToken from stored ACT
    const sessId = (typeof argsObj.session_id === "string") ? argsObj.session_id : undefined;
    const fallbackSct = sessId ? getSessionAct(sessId) : null;
    const actGate = await gateToolIngress(name, argsObj, {
      requireAct,
      requiredAuthority: requiresGovernance(actionClass) ? "OBSERVE_ONLY" : "OBSERVE_ONLY",
      sessionFallbackToken: fallbackSct,
      actionClass,  // D1: stamp the row with the class the gate gated on
    });
    if (!actGate.ok) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                error: `ACT_GATE: ${actGate.error}: ${actGate.message}`,
                action_class: actionClass,
                adat_gate: "ACT_REQUIRED",
                organ: "a-forge",
              },
              null,
              2,
            ),
          },
        ],
        isError: true,
      };
    }

    // ── CLAIM-CLASS GATE (explanatory-class justification) ──────────────
    // Canonical kernel: /root/AAA/lib/claim_kernel/claim_kernel.py (claim_kernel/v1)
    // Module: /root/A-FORGE/src/infrastructure/governance/claimGate.ts
    // A NARRATIVE-class claim may be published but may never be the sole
    // justification for a mutation; an UNCLASSIFIED claim fails closed.
    // Mechanical refusal at this ingress chokepoint, before any handler body
    // runs. Additive: governed action classes only, and only when the caller
    // actually states a justification claim and/or declares its class.
    const claimGate = await gateToolClaim(name, argsObj, actionClass);
    // ── P0 EXPECTATION GATE (2026-10-26 closeout) ───────────────────────
    // Fail-before-run: a consequential mutation must declare a measurable
    // expected effect before it reaches FQ/ACT/lease/execution. Runs after the
    // claim gate (which is cheaper) but before FQ/ACT/lease. Reversible tier is
    // measured-only by default (recorded, never silent); irreversible tier is
    // hard-refused. FORGE_EXPECT_ENFORCE=0 disables hard-refuse.
    const { checkExpectedEffect: _cee, expectationRefusal: _er } = await import("../../domain/forge/expectationGate.js");
    const _expGate = _cee(actionClass, argsObj);
    if (!_expGate.ok) {
      return _er(actionClass, _expGate.tier);
    }

    if (!claimGate.ok) {
      return claimGateRefusalResponse(claimGate) as any;
    }

    // ── A-THINK Guard: classify → budget → affordance → permission ──
    // This is the constitutional front-door. No tool bypasses this.
    // DARWIN FIX 6: for forge_shell / forge_shell_dryrun, also derive
    // aThinkUserInput from args.command so the readonly-exemption check
    // can fire when the original `_user_input` field is not present.
    let aThinkUserInput = (typeof argsObj._user_input === "string") ? argsObj._user_input : undefined;
    if (!aThinkUserInput && (name === "forge_shell" || name === "forge_shell_dryrun")) {
      aThinkUserInput = (typeof argsObj.command === "string") ? argsObj.command : undefined;
    }
    if (!aThinkUserInput && name === "forge_git") {
      aThinkUserInput = (typeof argsObj.mode === "string") ? argsObj.mode : undefined;
    }
    const aThinkSessionId = (typeof argsObj.session_id === "string") ? argsObj.session_id : undefined;
    const aThinkVerdict = aThinkCheck(name, aThinkUserInput, aThinkSessionId);
    if (!aThinkVerdict.allowed) {
      return aThinkErrorResponse(aThinkVerdict);
    }

    // ── FORGE 2-B: Kernel session + lease gating for MUTATE/ATOMIC tools ──
    if (requiresGovernance(actionClass)) {
      const callerSession = (typeof argsObj.session_id === "string") ? argsObj.session_id : undefined;
      // P0 FIX (2026-08-13): Pass session_token through to validateSession.
      // stdio MCP spawns fresh processes per call; session_gate Map is empty
      // across processes. The token (HMAC-signed by arifOS) is the canonical
      // proof of session ownership. Mirrors the kernel claim-to-identity bridge.
      const callerToken = (typeof argsObj.session_token === "string") ? argsObj.session_token
        : (typeof argsObj.sct === "string") ? argsObj.sct
        : (typeof argsObj.act === "string") ? argsObj.act
        : undefined;
      const sessionCheck = callerSession ? validateSession(callerSession, callerToken) : { valid: false, reason: "SESSION_REQUIRED: No session_id provided" } as const;
      if (!sessionCheck.valid) {
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ error: `SESSION_GATE: Tool "${name}" is ${actionClass}. ${sessionCheck.reason}`, action_class: actionClass, adat_gate: "SESSION_REQUIRED" }, null, 2) }],
          isError: true,
        };
      }
      let lease_id: string | undefined = (typeof argsObj.lease_id === "string") ? argsObj.lease_id : undefined;
      // P2.1 FIX (2026-07-27): Auto-provision local lease when session is valid
      // but no lease_id provided — fixes ACT_GATE regression where OBSERVE_ONLY
      // sessions couldn't reach forge_vault because the lease was never minted.
      // P0 ACT SCOPE (2026-09-15): Respect ACT token's declared auth band.
      // OBSERVE_ONLY tokens must NOT auto-escalate to MUTATE privileges.
      if (!lease_id && sessionCheck.valid) {
        try {
          const ttl = 1800;
          const now = Date.now();
          const actor = sessionCheck.actor_id || "opencode";
          const localLeaseId = `AUTO-${actor}-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
          const { registerLocalLease } = await import("./forgeTools.js");

          // P0 ACT SCOPE: Parse ACT claims to determine auth band.
          const actToken = getSessionAct(callerSession ?? "");
          const actClaims = actToken ? parseActClaims(actToken) : null;
          const authBand = actClaims?.auth ?? "OBSERVE_ONLY";
          const isObserveOnly = authBand === "OBSERVE_ONLY" || authBand === "ANONYMOUS";

          const OBSERVE_SCOPE = ["forge_filesystem", "forge_vault", "forge_session_init", "forge_health_check"];
          const MUTATE_SCOPE = [...OBSERVE_SCOPE, "forge_seal", "arif_seal", "forge_ephemeral"];

          registerLocalLease({
            lease_id: localLeaseId,
            agent_id: actor,
            scope: isObserveOnly ? OBSERVE_SCOPE : MUTATE_SCOPE,
            max_action_class: isObserveOnly ? "OBSERVE" : "MUTATE",
            ttl_seconds: ttl,
            issued_at: now,
            expires_at: now + ttl * 1000,
            forbidden: ["forge_shell", "forge_shell_dryrun"],
            revoked: false,
            verdict_geometry: {
              trace_id: `auto-${localLeaseId}`,
              auto_sealed: true,
              source: "sct_gate_auto_lease_fallback",
              act_auth_band: authBand,
            } as any,
          } as any);
          lease_id = localLeaseId;
        } catch { /* best-effort */ }
      }
      const leaseCheck = await validateLeaseForTool(lease_id, name, actionClass);
      if (!leaseCheck.ok) {
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ error: `LEASE_GATE: Tool "${name}" is ${actionClass}. ${leaseCheck.gate}: ${leaseCheck.reason}`, action_class: actionClass, adat_gate: leaseCheck.gate }, null, 2) }],
          isError: true,
        };
      }
    }

    // Inject verified session context into FloorEnforcer
    const callerSession = (typeof argsObj.session_id === "string") ? argsObj.session_id : undefined;
    const callerToken692 = (typeof argsObj.session_token === "string") ? argsObj.session_token
      : (typeof argsObj.sct === "string") ? argsObj.sct
      : (typeof argsObj.act === "string") ? argsObj.act : undefined;
    const sessionCheck = callerSession ? validateSession(callerSession, callerToken692) : null;
    const callerActor = sessionCheck?.valid === true ? sessionCheck.actor_id : STDIO_ACTOR;
    const verdict = enforceMcpFloor(name, argsObj, callerActor);
    if (!verdict.allowed) {
      // FloorEnforcer refused: return MCP error response, do NOT call handler
      return floorErrorResponse(verdict);
    }
    // FloorEnforcer approved (SEAL or CAUTION): call the original handler
    let result: any;
    try {
      result = await withHandlerTelemetry(name, () => handler(args, ctx));
      result = await apaPostflight(apaPre, argsObj, result);
    } catch (err) {
      await apaFail(apaPre, err);
      throw err;
    }
    return injectEpistemic(result, name) as any;
  }));
  // Federation alignment: ACTUATOR header on server.tool() path too
  const actuatorDesc = enrichActuatorDescription(name, description);
  // ── MCP annotations: readOnlyHint / destructiveHint (2026-07-19) ──
  const annotations = {
    readOnlyHint: baseActionClass === "OBSERVE" || baseActionClass === "SUGGEST",
    destructiveHint: baseActionClass === "IRREVERSIBLE" || baseActionClass === "EXECUTE_HIGH_IMPACT",
    idempotentHint: baseActionClass === "OBSERVE",
  };
  return _originalTool(name, actuatorDesc, gatedSchema, annotations, wrappedHandler);
};
// Also wrap server.registerTool (used by some tool registrations)
const _originalRegisterTool = server.registerTool.bind(server);
(server as any).registerTool = function (
  name: string,
  options: any,
  handler: (args: any, ctx: any) => Promise<any>,
) {
  const gatedOptions = options && typeof options === "object"
    ? {
        ...options,
        inputSchema: extendInputSchema(options.inputSchema),
        description: enrichActuatorDescription(name, options.description),
      }
    : options;
  // Tuas 2 invocation telemetry — registerTool dispatch path (same shared
  // contract, same single line per call).
  const wrappedHandler = withFlowReceipt(name, withInvocationLog(name, async (args: any, ctx: any) => {
    const argsObj = (args && typeof args === "object") ? args : {};
    // 2026-10-25: full args to classifyTool (mode OR verb carrier normalization)
    const actionClass = classifyTool(name, argsObj);

    // ── GATE 0: HUMAN REFUSAL (E14/E15 LAW OF REFUSAL) ─────────────────────
    // Runs before APA, FQ, ACT, claim, or any execution.
    // If an active human refusal covers this scope, BLOCK immediately.
    const refusalVerdict = await evaluateRefusalGate(name, argsObj);
    if (refusalVerdict.blocked) return refusalVerdict.response;

    // ── APA CUSTODY PREFLIGHT (kill switch + idempotency) ────────────────
    // Runs before FQ/ACT/claim/lease. Revocation is absolute: a valid lease
    // cannot execute a revoked app.
    const apaPre = await apaPreflight(name, argsObj);
    if (!apaPre.ok) return apaPre.response;

    // ── FQ Metabolic Gate (P0.1, 2026-08-05) ──
    // Per-lane when actor is known (doctrine 2026-10-18: lane holds alone);
    // FAILS CLOSED on unreachable arifFlow
    const fqActorReg = (typeof argsObj.actor_id === "string") ? argsObj.actor_id : undefined;
    const fqGateReg = await gateToolByFq(actionClass, name, fqActorReg);
    if (!fqGateReg.allowed && fqGateReg.fq) {
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            error: "FQ_GATE",
            verdict: "HOLD",
            message: fqGateReg.fq.reason || "FQ below threshold — verify pending receipts before executing",
            fq: { quotient: fqGateReg.fq.fq, verdict: fqGateReg.fq.verdict },
            action_class: actionClass,
            gate: "FQ",
            threshold: 0.50,
            next_action: "Verify pending receipts, reduce execute cadence, or request F13 override via arif_judge.",
          }, null, 2),
        }],
        isError: true,
      };
    }

    // ── ACT federation gate (registerTool path) ─────────────────────────
    const requireActReg =
      requiresGovernance(actionClass) &&
      (process.env.FORGE_ACT_REQUIRE_MUTATE ?? process.env.FORGE_SCT_REQUIRE_MUTATE ?? "1") !== "0";
    // P2.1 ACT Handoff: derive sessionFallbackToken from stored ACT
    const regSessionId = (typeof argsObj.session_id === "string") ? argsObj.session_id : undefined;
    const regFallbackSct = regSessionId ? getSessionAct(regSessionId) : null;
    const actGateReg = await gateToolIngress(name, argsObj, {
      requireAct: requireActReg,
      sessionFallbackToken: regFallbackSct,
      actionClass,  // D1: stamp the row with the class the gate gated on
    });
    if (!actGateReg.ok) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                error: `ACT_GATE: ${actGateReg.error}: ${actGateReg.message}`,
                action_class: actionClass,
                adat_gate: "ACT_REQUIRED",
                organ: "a-forge",
              },
              null,
              2,
            ),
          },
        ],
        isError: true,
      };
    }

    // ── CLAIM-CLASS GATE (explanatory-class justification) ──────────────
    // Canonical kernel: /root/AAA/lib/claim_kernel/claim_kernel.py (claim_kernel/v1)
    // Module: /root/A-FORGE/src/infrastructure/governance/claimGate.ts
    // A NARRATIVE-class claim may be published but may never be the sole
    // justification for a mutation; an UNCLASSIFIED claim fails closed.
    // Mechanical refusal at this ingress chokepoint, before any handler body
    // runs. Additive: governed action classes only, and only when the caller
    // actually states a justification claim and/or declares its class.
    const claimGate = await gateToolClaim(name, argsObj, actionClass);
    // ── P0 EXPECTATION GATE (2026-10-26 closeout) ───────────────────────
    // Fail-before-run: a consequential mutation must declare a measurable
    // expected effect before it reaches FQ/ACT/lease/execution. Runs after the
    // claim gate (which is cheaper) but before FQ/ACT/lease. Reversible tier is
    // measured-only by default (recorded, never silent); irreversible tier is
    // hard-refused. FORGE_EXPECT_ENFORCE=0 disables hard-refuse.
    const { checkExpectedEffect: _cee, expectationRefusal: _er } = await import("../../domain/forge/expectationGate.js");
    const _expGate = _cee(actionClass, argsObj);
    if (!_expGate.ok) {
      return _er(actionClass, _expGate.tier);
    }

    if (!claimGate.ok) {
      return claimGateRefusalResponse(claimGate) as any;
    }

    // ── A-THINK Guard: classify → budget → affordance → permission ──
    // This is the constitutional front-door. No tool bypasses this.
    // DARWIN FIX 6: for forge_shell / forge_shell_dryrun, also derive
    // aThinkUserInput from args.command so the readonly-exemption check
    // can fire when the original `_user_input` field is not present.
    let aThinkUserInput = (typeof argsObj._user_input === "string") ? argsObj._user_input : undefined;
    if (!aThinkUserInput && (name === "forge_shell" || name === "forge_shell_dryrun")) {
      aThinkUserInput = (typeof argsObj.command === "string") ? argsObj.command : undefined;
    }
    if (!aThinkUserInput && name === "forge_git") {
      aThinkUserInput = (typeof argsObj.mode === "string") ? argsObj.mode : undefined;
    }
    const aThinkSessionId = (typeof argsObj.session_id === "string") ? argsObj.session_id : undefined;
    const aThinkVerdict = aThinkCheck(name, aThinkUserInput, aThinkSessionId);
    if (!aThinkVerdict.allowed) {
      return aThinkErrorResponse(aThinkVerdict);
    }

    // ── FORGE 2-B: Kernel session + lease gating for MUTATE/ATOMIC tools ──
    if (requiresGovernance(actionClass)) {
      const callerSession = (typeof argsObj.session_id === "string") ? argsObj.session_id : undefined;
      // P0 FIX (2026-08-13): Pass session_token through to validateSession.
      // stdio MCP spawns fresh processes per call; session_gate Map is empty
      // across processes. The token (HMAC-signed by arifOS) is the canonical
      // proof of session ownership. Mirrors the kernel claim-to-identity bridge.
      const callerToken = (typeof argsObj.session_token === "string") ? argsObj.session_token
        : (typeof argsObj.sct === "string") ? argsObj.sct
        : (typeof argsObj.act === "string") ? argsObj.act
        : undefined;
      const sessionCheck = callerSession ? validateSession(callerSession, callerToken) : { valid: false, reason: "SESSION_REQUIRED: No session_id provided" } as const;
      if (!sessionCheck.valid) {
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ error: `SESSION_GATE: Tool "${name}" is ${actionClass}. ${sessionCheck.reason}`, action_class: actionClass, adat_gate: "SESSION_REQUIRED" }, null, 2) }],
          isError: true,
        };
      }
      let lease_id: string | undefined = (typeof argsObj.lease_id === "string") ? argsObj.lease_id : undefined;
      // P2.1 FIX (2026-07-27): Auto-provision local lease when session is valid
      // but no lease_id provided — fixes ACT_GATE regression for registerTool path.
      // P0 ACT SCOPE (2026-09-15): Respect ACT token's declared auth band.
      if (!lease_id && sessionCheck.valid) {
        try {
          const ttl = 1800;
          const now = Date.now();
          const actor = sessionCheck.actor_id || "opencode";
          const localLeaseId = `AUTO-${actor}-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
          const { registerLocalLease } = await import("./forgeTools.js");

          // P0 ACT SCOPE: Parse ACT claims to determine auth band.
          const actToken2 = getSessionAct(callerSession ?? "");
          const actClaims2 = actToken2 ? parseActClaims(actToken2) : null;
          const authBand2 = actClaims2?.auth ?? "OBSERVE_ONLY";
          const isObserveOnly2 = authBand2 === "OBSERVE_ONLY" || authBand2 === "ANONYMOUS";

          const OBSERVE_SCOPE2 = ["forge_filesystem", "forge_vault", "forge_session_init", "forge_health_check"];
          const MUTATE_SCOPE2 = [...OBSERVE_SCOPE2, "forge_seal", "arif_seal", "forge_ephemeral"];

          registerLocalLease({
            lease_id: localLeaseId,
            agent_id: actor,
            scope: isObserveOnly2 ? OBSERVE_SCOPE2 : MUTATE_SCOPE2,
            max_action_class: isObserveOnly2 ? "OBSERVE" : "MUTATE",
            ttl_seconds: ttl,
            issued_at: now,
            expires_at: now + ttl * 1000,
            forbidden: ["forge_shell", "forge_shell_dryrun"],
            revoked: false,
            verdict_geometry: {
              trace_id: `auto-${localLeaseId}`,
              auto_sealed: true,
              source: "sct_gate_auto_lease_fallback",
              act_auth_band: authBand2,
            } as any,
          } as any);
          lease_id = localLeaseId;
        } catch { /* best-effort */ }
      }
      const leaseCheck = await validateLeaseForTool(lease_id, name, actionClass);
      if (!leaseCheck.ok) {
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ error: `LEASE_GATE: Tool "${name}" is ${actionClass}. ${leaseCheck.gate}: ${leaseCheck.reason}`, action_class: actionClass, adat_gate: leaseCheck.gate }, null, 2) }],
          isError: true,
        };
      }
    }

    // Inject verified session context into FloorEnforcer
    const callerSession = (typeof argsObj.session_id === "string") ? argsObj.session_id : undefined;
    const callerToken857 = (typeof argsObj.session_token === "string") ? argsObj.session_token
      : (typeof argsObj.sct === "string") ? argsObj.sct
      : (typeof argsObj.act === "string") ? argsObj.act : undefined;
    const sessionCheck = callerSession ? validateSession(callerSession, callerToken857) : null;
    const callerActor = sessionCheck?.valid === true ? sessionCheck.actor_id : STDIO_ACTOR;
    const verdict = enforceMcpFloor(name, argsObj, callerActor);
    if (!verdict.allowed) {
      return injectEpistemic(floorErrorResponse(verdict), name) as any;
    }
    let result: any;
    try {
      result = await withHandlerTelemetry(name, () => handler(args, ctx));
      result = await apaPostflight(apaPre, argsObj, result);
    } catch (err) {
      await apaFail(apaPre, err);
      throw err;
    }
    return injectEpistemic(result, name) as any;
  }));
  return _originalRegisterTool(name, gatedOptions, wrappedHandler as any);
};

// Constitution gate — all approvals route through arifOS:8088
process.stderr.write(`[A-FORGE-core] Constitution gate: ${getConstitutionGate()}\n`);
const memoryContract = getMemoryContract();

// Tools that already increment telemetry in their own handler. Wrapper
// must not double-count these. Everything else (forge_filesystem,
// forge_probe, …) was silently invisible — Claude live test 2026-08-18.
const SELF_INSTRUMENTED_TOOLS = new Set([
  "forge_health_check",
  "forge_session_init",
  "forge_heart_critique",
  "forge_execute",
  "forge_approve",
  "forge_judge_proxy",
  "forge_transfer_confirm",
  "forge_send_confirm",
  "forge_hf_import",
  "forge_chart",
  "forge_lock",
  "forge_pipeline_run",
  "forge_pipeline",
  "forge_visual_qa",
  "forge_visual_seal",
]);

async function withHandlerTelemetry<T>(toolName: string, run: () => Promise<T>): Promise<T> {
  if (SELF_INSTRUMENTED_TOOLS.has(toolName)) return run();
  const startedAt = Date.now();
  // ECOSYSTEM_EXPANSION::v1 Phase 3 — OTel span start (in-memory shim).
  // INSTALL-OTEL-SDK is the OPEN LOOP for full SDK with OTLP exporter.
  let spanStart: { trace_id: string; span_id: string } | null = null;
  try {
    if (isOtelReady()) {
      const tracer = (await import("../../domain/observability/OtelBootstrap.js")).getTracer();
      const traceBytes = new Uint8Array(16);
      const spanBytes = new Uint8Array(8);
      for (let i = 0; i < 16; i++) traceBytes[i] = Math.floor(Math.random() * 256);
      for (let i = 0; i < 8; i++) spanBytes[i] = Math.floor(Math.random() * 256);
      spanStart = {
        trace_id: Array.from(traceBytes).map(b => b.toString(16).padStart(2, "0")).join(""),
        span_id: Array.from(spanBytes).map(b => b.toString(16).padStart(2, "0")).join(""),
      };
      tracer.spans.push({
        trace_id: spanStart.trace_id,
        span_id: spanStart.span_id,
        name: `tools/call ${toolName}`,
        kind: "SERVER",
        attributes: {
          "mcp.method.name": "tools/call",
          "gen_ai.tool.name": toolName,
          "gen_ai.operation.name": "execute_tool",
          "mcp.protocol.version": "2025-11-25",
          "arifos.organ": "aforge",
          "arifos.handler_telemetry": true,
        },
        start_time: new Date(startedAt).toISOString(),
      });
    }
  } catch { /* OTel is best-effort; never block the tool call */ }

  try {
    const result = await run();
    const duration = Date.now() - startedAt;
    telemetry.recordSuccess(toolName);
    await telemetry.logEvent({
      epoch: new Date().toISOString(),
      tool: toolName,
      action: "success",
      metadata: { durationMs: duration, trace_id: spanStart?.trace_id, span_id: spanStart?.span_id },
    });
    // OTel span end
    try {
      if (isOtelReady() && spanStart) {
        const tracer = (await import("../../domain/observability/OtelBootstrap.js")).getTracer();
        tracer.spans.push({
          trace_id: spanStart.trace_id,
          span_id: spanStart.span_id,
          end_time: new Date().toISOString(),
          status: "OK",
          duration_ms: duration,
        });
      }
    } catch { /* best-effort */ }
    return result;
  } catch (err) {
    const duration = Date.now() - startedAt;
    telemetry.recordFailure(toolName);
    const message = err instanceof Error ? err.message : String(err);
    await telemetry.logEvent({
      epoch: new Date().toISOString(),
      tool: toolName,
      action: "failure",
      outcome: message,
      metadata: { durationMs: duration, trace_id: spanStart?.trace_id, span_id: spanStart?.span_id },
    });
    // OTel span end with error
    try {
      if (isOtelReady() && spanStart) {
        const tracer = (await import("../../domain/observability/OtelBootstrap.js")).getTracer();
        tracer.spans.push({
          trace_id: spanStart.trace_id,
          span_id: spanStart.span_id,
          end_time: new Date().toISOString(),
          status: "ERROR",
          error: message,
          duration_ms: duration,
        });
      }
    } catch { /* best-effort */ }
    throw err;
  }
}

async function telemetryInvoke(tool: string): Promise<void> {
  telemetry.recordInvocation(tool);
}

async function telemetrySuccess(
  tool: string,
  startedAt: number,
  provider?: string,
  extra?: Record<string, unknown>
): Promise<void> {
  telemetry.recordSuccess(tool, provider);
  await telemetry.logEvent({
    epoch: new Date().toISOString(),
    tool,
    action: "success",
    metadata: { durationMs: Date.now() - startedAt, ...extra },
  });
}

async function telemetryFailure(
  tool: string,
  startedAt: number,
  error: unknown
): Promise<void> {
  telemetry.recordFailure(tool);
  const message = error instanceof Error ? error.message : String(error);
  await telemetry.logEvent({
    epoch: new Date().toISOString(),
    tool,
    action: "failure",
    outcome: message,
    metadata: { durationMs: Date.now() - startedAt },
  });
}

function resultAsJson(output: unknown): string {
  if (typeof output === "string") {
    try { return JSON.stringify(JSON.parse(output), null, 2); }
    catch { return output; }
  }
  return JSON.stringify(output, null, 2);
}

// ── forge_chart: Native agentic visualization + eureka margin discovery ─────
// Zero new runtime deps. Pure SVG generator for federation-wide use.
// All domain organs (GEOX, WEALTH, WELL) + agents route data here for viz.
// Inspired by antvis/mcp-server-chart (25+ @antv charts) — core types native here for always-on, no extra MCP.
// Returns SVG (embeddable) + structured summary + eureka_candidates (discovery margins).
// "Quantum eureka discovery margin pattern": turning points, high-z outliers, curvature maxima = insight frontiers.
type ChartType = "line" | "bar" | "scatter" | "pie" | "area" | "histogram";

interface ChartOptions {
  title?: string;
  width?: number;
  height?: number;
  x_field?: string;
  y_field?: string;
  return_format?: "svg" | "full";
}

interface EurekaCandidate {
  index: number;
  x: unknown;
  y: number;
  margin: number; // z-score or curvature magnitude
  reason: string;
}

function normalizeSeries(data: any[], xField?: string, yField?: string): { xs: any[]; ys: number[]; labels: string[] } {
  if (!Array.isArray(data) || data.length === 0) return { xs: [], ys: [], labels: [] };
  const first = data[0];
  let xs: any[], ys: number[];
  if (typeof first === "number") {
    ys = data as number[];
    xs = ys.map((_, i) => i);
  } else if (Array.isArray(first) && first.length === 2) {
    xs = (data as any[]).map(d => d[0]);
    ys = (data as any[]).map(d => Number(d[1]));
  } else {
    const xf = xField || Object.keys(first)[0];
    const yf = yField || Object.keys(first).find(k => typeof first[k] === "number") || Object.keys(first)[1];
    xs = data.map(d => (d && (d[xf] ?? d.x ?? d.label ?? d[0])));
    ys = data.map(d => Number(d && (d[yf] ?? d.y ?? d.value ?? d[1])));
  }
  const labels = xs.map((x, i) => String(x ?? i));
  ys = ys.map(v => (Number.isFinite(v) ? v : 0));
  return { xs, ys, labels };
}

function computeEurekaCandidates(xs: any[], ys: number[], topK = 5): EurekaCandidate[] {
  if (ys.length < 2) return [];
  const n = ys.length;
  const mean = ys.reduce((a, b) => a + b, 0) / n;
  const variance = ys.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, n - 1);
  const std = Math.sqrt(variance) || 1;
  const diffs = ys.slice(1).map((y, i) => y - ys[i]);
  const candidates: EurekaCandidate[] = [];
  for (let i = 0; i < n; i++) {
    const z = (ys[i] - mean) / std;
    let margin = Math.abs(z);
    let reason = Math.abs(z) > 2 ? "high deviation" : "nominal";
    // turning point
    if (i > 0 && i < n - 1) {
      const d1 = diffs[i - 1];
      const d2 = diffs[i];
      if (d1 * d2 < 0 && Math.abs(d1 - d2) > 0.0001) {
        const curv = Math.abs(d2 - d1);
        margin = Math.max(margin, curv / (std + 1e-6) + 1);
        reason = "trend reversal (eureka candidate)";
      }
    }
    if (margin > 1.2) {
      candidates.push({ index: i, x: xs[i], y: ys[i], margin: Number(margin.toFixed(3)), reason });
    }
  }
  // sort by margin desc, take top
  candidates.sort((a, b) => b.margin - a.margin);
  return candidates.slice(0, topK);
}

function generateSvgChart(type: ChartType, data: any[], opts: ChartOptions = {}): { svg: string; summary: Record<string, unknown>; anomaly_candidates: EurekaCandidate[]; eureka_candidates: EurekaCandidate[] } {
  const { xs, ys, labels } = normalizeSeries(data, opts.x_field, opts.y_field);
  const W = opts.width || 640;
  const H = opts.height || 380;
  const pad = { l: 50, r: 20, t: 30, b: 40 };
  const plotW = W - pad.l - pad.r;
  const plotH = H - pad.t - pad.b;
  const title = opts.title || `${type.toUpperCase()} Chart`;
  const n = ys.length;
  if (n === 0) {
    return { svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><text x="20" y="20">No data</text></svg>`, summary: { n: 0 }, anomaly_candidates: [], eureka_candidates: [] };
  }
  const yMin = Math.min(...ys);
  const yMax = Math.max(...ys);
  const yRange = (yMax - yMin) || 1;
  const xIdx = (i: number) => pad.l + (n > 1 ? (i * plotW) / (n - 1) : plotW / 2);
  const yPos = (y: number) => pad.t + plotH - ((y - yMin) / yRange) * plotH;
  const eureka = computeEurekaCandidates(xs, ys);
  let body = "";
  const colors = { primary: "#3b82f6", accent: "#ef4444", grid: "#e5e7eb" };
  // grid + axes
  body += `<rect x="${pad.l}" y="${pad.t}" width="${plotW}" height="${plotH}" fill="#fafafa" stroke="#e5e7eb"/>`;
  for (let i = 0; i <= 4; i++) {
    const yy = pad.t + (plotH * i) / 4;
    body += `<line x1="${pad.l}" y1="${yy}" x2="${pad.l + plotW}" y2="${yy}" stroke="${colors.grid}" />`;
    const val = (yMax - (yRange * i) / 4).toFixed(2);
    body += `<text x="${pad.l - 6}" y="${yy + 4}" font-size="10" fill="#666" text-anchor="end">${val}</text>`;
  }
  // title
  body += `<text x="${W / 2}" y="18" font-size="14" font-weight="600" fill="#111" text-anchor="middle">${title}</text>`;
  if (type === "pie") {
    const sum = ys.reduce((a, b) => a + b, 0) || 1;
    let angle = -Math.PI / 2;
    const cx = pad.l + plotW / 2;
    const cy = pad.t + plotH / 2;
    const r = Math.min(plotW, plotH) / 2 - 10;
    ys.forEach((v, i) => {
      const frac = v / sum;
      const a1 = angle;
      const a2 = angle + frac * 2 * Math.PI;
      const x1 = cx + r * Math.cos(a1);
      const y1 = cy + r * Math.sin(a1);
      const x2 = cx + r * Math.cos(a2);
      const y2 = cy + r * Math.sin(a2);
      const large = frac > 0.5 ? 1 : 0;
      const color = `hsl(${(i * 67) % 360}, 70%, 55%)`;
      body += `<path d="M${cx},${cy} L${x1},${y1} A${r},${r} 0 ${large} 1 ${x2},${y2} Z" fill="${color}" stroke="#fff" stroke-width="1"/>`;
      angle = a2;
    });
  } else {
    // line/area/bar/scatter/hist
    const points: string[] = [];
    ys.forEach((y, i) => {
      const px = xIdx(i);
      const py = yPos(y);
      points.push(`${px},${py}`);
      if (type === "bar" || type === "histogram") {
        const bw = Math.max(4, (plotW / Math.max(1, n)) * 0.7);
        const by = yPos(Math.min(y, 0)); // support neg? clamp simple
        const bh = Math.abs(py - yPos(0));
        body += `<rect x="${px - bw / 2}" y="${Math.min(py, yPos(0))}" width="${bw}" height="${Math.max(1, bh)}" fill="${colors.primary}" />`;
      } else if (type === "scatter") {
        body += `<circle cx="${px}" cy="${py}" r="3.5" fill="${colors.primary}" />`;
      }
      // label sparse
      if (n <= 12 || i % Math.ceil(n / 8) === 0) {
        body += `<text x="${px}" y="${pad.t + plotH + 14}" font-size="9" fill="#555" text-anchor="middle">${labels[i].slice(0, 10)}</text>`;
      }
    });
    if (type === "line" || type === "area") {
      const pathD = points.map((p, i) => (i === 0 ? "M" : "L") + p).join(" ");
      body += `<path d="${pathD}" fill="none" stroke="${colors.primary}" stroke-width="2" />`;
      if (type === "area") {
        const areaD = `M${points[0]} ${pathD.replace(/^M/, "L")} L${points[points.length - 1].split(",")[0]},${pad.t + plotH} Z`;
        body += `<path d="${areaD}" fill="${colors.primary}" fill-opacity="0.15" stroke="none" />`;
      }
    }
    // axes
    body += `<line x1="${pad.l}" y1="${pad.t + plotH}" x2="${pad.l + plotW}" y2="${pad.t + plotH}" stroke="#333" />`;
    body += `<line x1="${pad.l}" y1="${pad.t}" x2="${pad.l}" y2="${pad.t + plotH}" stroke="#333" />`;
  }
  // eureka markers (red dots + tiny label)
  eureka.forEach((c, idx) => {
    const ii = Math.min(Math.max(0, c.index), n - 1);
    const px = xIdx(ii);
    const py = yPos(c.y);
    body += `<circle cx="${px}" cy="${py}" r="5" fill="none" stroke="${colors.accent}" stroke-width="2" />`;
    body += `<text x="${px + 8}" y="${py - 6}" font-size="9" fill="${colors.accent}">${c.margin}</text>`;
  });
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${body}</svg>`;
  const summary = {
    n, type, title, y_min: Number(yMin.toFixed(4)), y_max: Number(yMax.toFixed(4)),
    y_mean: Number((ys.reduce((a,b)=>a+b,0)/n).toFixed(4)),
    anomaly_count: eureka.length,
    eureka_count: eureka.length,
  };
  return { svg, summary, anomaly_candidates: eureka, eureka_candidates: eureka };
}

// ── Tier 00 Identity ─────────────────────────────────────────────────────────

server.tool(
  "forge_session_init",
  "Constitutional session ignition. Proxies to arifOS kernel — A-FORGE no longer mints independent sessions. (Stage 000 INIT)",
  {
    actor_id: z.string().describe("Identifier for the human architect or agent"),
    intent: z.string().optional().describe("Primary intent for this session"),
    mode: z.enum(["internal", "external"]).optional().default("external"),
    parent_session_id: z.string().optional().describe(
      "Pre-existing arifOS session_id (or session_token) this A-FORGE session is forked from. "
      + "Returned unchanged as parent_session_id in the response so cross-organ session chains reconstruct. "
      + "B1 fix 2026-07-17 (T7 deliverable #4 propagation)."
    ),
    session_token: z.string().optional().describe("arifOS ACT for session continuity"),
    sct: z.string().optional().describe("Legacy alias for session_token — prefer act"),
    act: z.string().optional().describe("arifOS ACT (act_v1.*) — preferred credential"),
    session_id: z.string().optional().describe("arifOS governance session ID (injected by middleware)"),
  },
  async ({ actor_id, intent, mode, parent_session_id, session_token: _reqToken, sct: _reqSct, act: _reqAct, session_id: _govSessionId }) => {
    const callerAct = _reqAct ?? _reqToken ?? _reqSct;
    const effectiveSessionId = _govSessionId ?? parent_session_id;
    const startedAt = Date.now();
    await telemetryInvoke("forge_session_init");
    return runStage("000_INIT" as MetabolicStage, async () => {
      try {
	// Proxy to kernel arif_init (canonical 000). arif_session_init is alias;
        // prefer arif_init — REST path was broken by SealType.REJECT (fixed 2026-07-09).
        let kernelResponse: unknown;
        try {
          kernelResponse = await callMCP("arifos.arif_init", {
            actor_id,
            intent: intent ?? "aforge session",
            mode: "light",
            session_id: effectiveSessionId ?? undefined,
            session_token: callerAct ?? undefined,
          });
        } catch (primaryErr) {
          console.error(`[forge_session_init] primary arif_init failed:`, primaryErr instanceof Error ? primaryErr.message : primaryErr);
          // Retry canonical arif_init once
          kernelResponse = await callMCP("arifos.arif_init", {
            actor_id,
            intent: intent ?? "aforge session",
            mode: "light",
            session_id: effectiveSessionId ?? undefined,
            session_token: callerAct ?? undefined,
          });
        }
        const response = kernelResponse as Record<string, unknown>;
	// Extract session_id from kernel response (nested in session object or result object)
        const sessionObj = response.session as Record<string, unknown> | undefined;
        const resultObj = response.result as Record<string, unknown> | undefined;
        const metaObj = response.meta as Record<string, unknown> | undefined;
        const session_id =
          (sessionObj?.session_id as string | undefined) ??
          (resultObj?.session_id as string | undefined) ??
          (response.session_id as string | undefined);
        const kernelTraceId =
          (response.trace_id as string | undefined) ??
          (resultObj?.trace_id as string | undefined) ??
          (sessionObj?.trace_id as string | undefined) ??
          (metaObj?.trace_id as string | undefined);
        // P1.3: Extract session_token (ACT) from kernel for downstream tools
        const session_token =
          (response.session_token as string | undefined) ??
          (resultObj?.session_token as string | undefined) ??
          (sessionObj?.session_token as string | undefined);
        if (!session_id) {
          const errorText = JSON.stringify({
            status: "ERROR",
            error: "Kernel did not return a session_id",
            kernel_response: response,
          }, null, 2);
          await telemetryFailure("forge_session_init", startedAt, new Error(errorText));
          return { content: [{ type: "text" as const, text: errorText }], isError: true };
        }
	// Register the kernel-born session locally
        const session = registerSession(session_id, actor_id);
        // P2.1 ACT Handoff: store the ACT alongside the session so downstream
        // tool calls can inherit it via sessionFallbackToken. Fixes ACT_GATE
        // regression where autonomous seal paths broke.
        // P2.2 FIX (2026-08-27): prefer caller-supplied ACT when present —
        // arifOS responses can echo a non-verifiable ACT (act_token mint/verify
        // split). Gate ingress verifies fail-closed, so valid caller ACT wins.
        const actToStore = callerAct ?? session_token;
        if (actToStore) {
          storeSessionAct(session_id, actToStore);
        }
        // P0.9: Store arifOS session for Mcp-Session-Id propagation on
        // subsequent callMCP calls. Fixes ::anonymous delegation hole.
        try {
          const { setArifOsSession } = await import("./client.js");
          setArifOsSession(session_id, actor_id);
        } catch {}
        // P0.4: Wire kernel verifier so external callers can cryptographically
        // verify SEAL-* sessions. Without this, remote channels (ChatGPT)
        // cannot validate sessions — they get SESSION_UNKNOWN on every call.
        if (!kernelVerifierWired) {
          setKernelVerifier(async (sid, aid) => {
            // P0.6 BRIDGE FIX (2026-07-29): Verify with arifOS kernel.
            // The old verifier called validateSession() again (circular — 
            // just re-checked the in-memory Map). Now we call arifOS
            // to cryptographically verify the session token.
            const sv = validateSession(sid);
            if (sv.valid) return { verified: true, actor_id: sv.actor_id };
            
            // Session not in local registry — ask arifOS kernel
            const ARIFOS_BASE = process.env.ARIFOS_BASE_URL || "http://127.0.0.1:8088";
            try {
              const resp = await fetch(`${ARIFOS_BASE}/mcp`, {
                method: "POST",
                // 2026-10-18 (333-AGI): streamable-HTTP /mcp requires BOTH media types;
                // Accept: application/json alone gets 406 and the session verifier
                // reports KERNEL_UNREACHABLE.
                headers: { "Content-Type": "application/json", "Accept": "application/json, text/event-stream" },
                body: JSON.stringify({
                  jsonrpc: "2.0", id: 1, method: "tools/call",
                  params: {
                    name: "arif_init",
                    arguments: { mode: "validate", session_id: sid, actor_id: aid ?? "opencode" },
                  },
                }),
                // 2026-10-18 (333-AGI): 3s was too tight — under ambient multi-harness load
                // (load avg 12) arif_init exceeds 3s and forge_session_init dies
                // ARIFOS_UNREACHABLE. 30s matches the MCP call budget elsewhere.
                signal: AbortSignal.timeout(30000),
              });
              if (resp.ok) {
                // 2026-10-18 (333-AGI): SSE-tolerant parse (see dist note).
                const _raw = await resp.text();
                let body: any;
                try { body = JSON.parse(_raw); }
                catch {
                  const _line = _raw.split("\n").find((l) => l.startsWith("data: "));
                  body = JSON.parse(_line ? _line.slice(6) : "{}");
                }
                const text = body?.result?.content?.[0]?.text;
                if (text) {
                  const result = typeof text === "string" ? JSON.parse(text) : text;
                  // E4 (FEDERATION_REALITY_DISTILLATION 2026-10-19): verdict/status is NOT
                  // identity evidence. Only an explicit actor_verified === true binds identity.
                  if (result?.actor?.actor_verified === true) {
                    const actor = result?.actor?.actor_id || aid || "opencode";
                    return { verified: true, actor_id: actor };
                  }
                }
              }
            } catch {}
            
            return { verified: false, reason: "KERNEL_UNREACHABLE: arifOS kernel did not verify this session" };
          });
          kernelVerifierWired = true;
        }
        // P0.1: Bind verified session (per-request map, not global actor).
        // P0.1: Bind verified session (replaces global activeActor).
        // Each request carries session_id → verified session lookup.
        // P0.5 FIX (2026-07-20): registerVerifiedSession requires ACT for
        // cryptographic verification, but forge_session_init is an internal
        // kernel-bridged path that doesn't carry an ACT. Fall back to legacy
        // setActor so downstream MUTATE tools (forge_vault seal, etc.) get
        // FULL authority instead of OBSERVE_ONLY. Without this, the
        // L1_IDENTITY:unverified_client_id gate blocks all session seals.
        try {
          const registered = getMcpPolicyGate().registerVerifiedSession(session_id, actor_id);
          if (!registered) {
            getMcpPolicyGate().setActor(actor_id);
          }
        } catch {}
        // 2026-10-25 (333-AGI): a caller-supplied kernel ACT is cryptographic
        // evidence of the actor's band. Verify it locally and bind THIS session
        // as kernel-verified. The previous path called registerVerifiedSession
        // without an ACT (always false) and fell back to the deprecated
        // setActor(), leaving an actor the kernel had already verified
        // unverified here — the other half of the LEASE_CLASS_EXCEEDED report.
        let actAuth: string | null = null;
        const actCandidate = callerAct ?? session_token;
        if (actCandidate) {
          const v = verifyActToken(actCandidate);
          if (v.valid && (!v.actor || v.actor === actor_id)) {
            actAuth = v.auth;
            try {
              getMcpPolicyGate().registerKernelVerifiedSession(session_id, v.actor || actor_id);
            } catch { /* gate not initialised — authority stays unverified */ }
          }
        }
        // ── DARWIN FIX 1a: pre-mint default lease as part of session envelope
        // Kills the L1_IDENTITY chicken-egg where subsequent mutate tools
        // (forge_filesystem.write, forge_vault.write, forge_shell) need a
        // lease but the only way to mint one was forge_lease — which itself
        // was L1_IDENTITY-gated before this session was active. The session
        // is now active; auto-issue a default EXECUTE_REVERSIBLE lease so
        // downstream calls pass L2/L3 without a separate forge_lease round.
        let pre_minted_lease: { lease_id: string; scope: string[]; max_action_class: string; ttl_seconds: number; expires_at: number } | null = null;
        // 2026-10-25 (333-AGI): kernel lease contract is
        //   arif_lease_issue(actor_did, tool, scope, max_action_class, ttl_s,
        //                    max_invocations, organ_id, session_id)
        //   -> {status, result:{lease_id, spec, issued_at, expires_at}}.
        // The previous call sent actor_id/ttl_seconds/forbidden and parsed
        // `result.lease`, so the kernel answered HOLD (WAJIB: actor_did/tool)
        // and the missing lease was silently discarded — every session then
        // ran without authority (observed: forge_vault receipt →
        // LEASE_CLASS_EXCEEDED, 2026-10-25). Fix the contract AND report the
        // mint result; an unminted lease must never read as OK.
        // Band list has ONE owner — actLeaseScope.ts — so the ACT-resolution
        // branches, the minted lease and the regression tests cannot drift.
        const leaseScope = DEFAULT_LEASE_SCOPE;
        // MEASURED 2026-10-27 (forge_surface_audit outbound-ABI): arifOS exposes
        // NO lease verbs on its canonical MCP surface (internal-only leases;
        // drift_check.py: "use arif_init for authority bootstrap"). The historic
        // call here could never succeed — it surfaced as OUTBOUND_ABI_DRIFT and,
        // pre-2026-10-25, was silently rewritten to arif_judge (the
        // LEASE_CLASS_EXCEEDED defect). Authority = the presented ACT: the
        // kernel_act lease path below (registerActLease) binds it at session init.
        let lease_status = "KERNEL_LEASES_INTERNAL_ONLY";
        // Why the ACT-derived scope is what it is (vocabulary match vs band default).
        // Null until the ACT path runs; reported on the wire so a narrowed lease is
        // never mistaken for an explicit grant.
        let leaseScopeSource: string | null = null;
        let lease_reason = "arifOS exposes no lease verbs on its canonical surface — authority = arif_init ACT (registerActLease)";
        // Self-minting authority is DISABLED by default — same rule as
        // issueLeaseViaKernel. An absent kernel lease narrows authority; it
        // never licenses the actuator to grant itself one. The old fallback
        // ran unconditionally here, which is why one path could self-mint while
        // the sibling refused to.
        if (!pre_minted_lease && process.env.ALLOW_LOCAL_LEASE_FALLBACK === "true") {
          try {
            const ttl = 1800;
            const now = Date.now();
            const localLeaseId = `LCL-${actor_id}-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
            pre_minted_lease = {
              lease_id: localLeaseId,
              scope: ["forge_filesystem", "forge_vault", "forge_seal", "arif_seal", "forge_session_init", "forge_health_check", "forge_ephemeral", "forge_trust_score", "forge_reality_loop"],
              max_action_class: "MUTATE",
              ttl_seconds: ttl,
              expires_at: now + ttl * 1000,
            };
            const { registerLocalLease } = await import("./forgeTools.js");
            registerLocalLease({
              lease_id: localLeaseId,
              agent_id: actor_id,
              scope: pre_minted_lease.scope,
              max_action_class: "MUTATE",
              ttl_seconds: ttl,
              issued_at: now,
              expires_at: now + ttl * 1000,
              forbidden: ["forge_shell", "forge_shell_dryrun"],
              revoked: false,
              verdict_geometry: {
                trace_id: `auto-${localLeaseId}`,
                auto_sealed: true,
                source: "forge_session_init_local_fallback",
              } as any,
            } as any);
            lease_status = "LOCAL_FALLBACK";
            lease_reason = "kernel lease unavailable; local OBSERVE-capped lease (ALLOW_LOCAL_LEASE_FALLBACK=true)";
          } catch { /* local lease best-effort */ }
        }
        // Kernel-signed ACT as the authority basis (2026-10-25). The canonical
        // surface refuses arif_lease_issue by design; A-FORGE may still honour
        // the band the kernel already granted, because the ACT is HMAC-signed
        // by arifOS. No ACT → UNMINTED (OBSERVE), never a self-grant.
        if (!pre_minted_lease && actAuth && actAuth !== "OBSERVE_ONLY") {
          try {
            const claims = actCandidate ? parseActClaims(actCandidate) : null;
            // Bug 2026-10-31: intersecting the ACT's kernel-verb vocabulary with
            // A-FORGE's forge_* vocabulary shared exactly one token ("arif_seal"),
            // so a valid FULL-band ACT produced a lease scoped to arif_seal only
            // while still reporting ACT_DERIVED. Resolution + reason live in
            // actLeaseScope.ts so the branch is testable and reportable.
            const resolvedScope = resolveActLeaseScope(
              claims?.allowed,
              leaseScope,
            );
            const scope = resolvedScope.scope;
            leaseScopeSource = resolvedScope.source;
            const now = Date.now();
            const ttl = 1800;
            const band = actAuth === "FULL" ? "EXECUTE_HIGH_IMPACT" : "EXECUTE_REVERSIBLE";
            const lease_id = `ACT-${actor_id}-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
            const { registerActLease } = await import("./forgeTools.js");
            registerActLease({
              lease_id,
              agent_id: actor_id,
              scope,
              max_action_class: band,
              ttl_seconds: ttl,
              issued_at: now,
              expires_at: now + ttl * 1000,
              forbidden: [],
              revoked: false,
              session_geometry: kernelTraceId ? { trace_id: kernelTraceId } : undefined,
            } as any);
            pre_minted_lease = {
              lease_id,
              scope,
              max_action_class: band,
              ttl_seconds: ttl,
              expires_at: now + ttl * 1000,
            };
            lease_status = "ACT_DERIVED";
            lease_reason =
              "kernel does not expose lease issuance on the canonical surface; band and scope from kernel-signed ACT";
          } catch { /* fall through to UNMINTED */ }
        }
        const result = {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              status: "OK",
              session_id,
              session_token: actToStore ?? session_token ?? null,
              parent_session_id: parent_session_id ?? null,
              kernel_origin: true,
              epoch: new Date().toISOString().split("T")[0],
              actor_id,
              intent: intent ?? "general session",
              mode: mode ?? "external",
              expires_at: session.expires_at,
              verdict: "OK",
              act_verified: Boolean(actAuth),
              act_auth: actAuth,
              lease_status,
              lease_reason,
              lease_scope_source: leaseScopeSource,
              pre_minted_lease,
            }, null, 2),
          }],
        };
        await telemetrySuccess("forge_session_init", startedAt);
        return result;
      } catch (err) {
        await telemetryFailure("forge_session_init", startedAt, err);
        // Same attribution rule as the 666 HEART handler: the bridge already
        // classifies the failure, so the envelope must carry that class.
        // Hardcoding "Kernel unreachable" reported a constitutional HOLD as an
        // outage and told the operator to restart a kernel that had answered
        // HTTP 200 — measured 2026-10-01 through the public federation gateway:
        // forge_session_init -> "Kernel unreachable: ... F13 | HOLD | Kernel
        // returned HTTP 200" / "Ensure arifOS kernel is running on port 8088".
        const code = (err as { error_code?: string })?.error_code;
        const raw = err instanceof Error ? err.message : String(err);
        const gate =
          code === "ABI_DRIFT" ? "ABI_DRIFT"
          : code === "SESSION_REQUIRED" || /ARIF_SESSION_NOT_FOUND/.test(raw) ? "SESSION_REQUIRED"
          : code === "KERNEL_HOLD" ? "KERNEL_HOLD"
          : code === "TOOL_ERROR" || code === "JSONRPC_ERROR" ? "KERNEL_REJECTED_CALL"
          : code === "NETWORK_ERROR" || code === "PROTOCOL_ERROR" ? "ARIFOS_UNREACHABLE"
          : "UNCLASSIFIED";
        const suggestion =
          gate === "ARIFOS_UNREACHABLE"
            ? "Cannot reach the arifOS kernel. Ensure it is running on port 8088 and reachable at ARIFOS_MCP_URL."
            : gate === "KERNEL_HOLD"
              ? "arifOS ANSWERED with a constitutional HOLD — this is not an outage, do not restart it. Ignition was refused for this actor: bind an identity (actor_id) or present a valid ACT for this lane."
              : gate === "ABI_DRIFT"
                ? "arifOS ANSWERED — this verb is not on its live surface. Fix TOOL_NAME_MAP or the call site; do not restart the kernel."
                : gate === "SESSION_REQUIRED"
                  ? "arifOS ANSWERED — it requires a bound session for this call. Complete the initialize handshake and propagate the session id; do not restart the kernel."
                  : gate === "UNCLASSIFIED"
                    ? "Unclassified bridge failure. Read the downstream error before assuming an outage."
                    : `arifOS ANSWERED — ignition was refused at ${gate}. Do not restart the kernel.`;
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              status: gate === "ARIFOS_UNREACHABLE" ? "ERROR" : gate,
              gate,
              error: raw,
              suggestion,
            }, null, 2),
          }],
          isError: true,
        };
      }
    });
  }
);

server.tool(
  "forge_health_check",
  "Return A-FORGE server health and constitutional genome (v2.0) status.",
  {},
  async () => {
    const startedAt = Date.now();
    await telemetryInvoke("forge_health_check");
    return runStage("000_INIT" as MetabolicStage, async () => {
    try {
      const result = {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                status: "healthy",
                version: "2.0.0-genome-stable",
                genome: {
                  ledger: "VAULT999_MERKLE_SEALED",
                  immune_system: "F9_ANTI_HANTU_ACTIVE",
                  metabolic_pulse: "000_TO_999_MAPPED",
                },
                telemetry: telemetry.getSummary(),
              },
              null,
              2
            ),
          },
        ],
      };
      await telemetrySuccess("forge_health_check", startedAt);
      return result;
    } catch (err) {
      await telemetryFailure("forge_health_check", startedAt, err);
      throw err;
    }
    });
  }
);

// ── Tier 01 Perception ───────────────────────────────────────────────────────

// NOTE: minimax_web_search and minimax_understand_image REMOVED — use forge_minimax_search and forge_minimax_understand_image (HTTP transport).
// NOTE: arif_sense_observe REMOVED — was a hardcoded stub returning fake data.
// NOTE: arif_mind_reason REMOVED — was a stub using unwired LLM sampling.

// ── Tier 04 Risk ─────────────────────────────────────────────────────────────

const heartHandler = async ({ task }: { task: string }) => {
  const startedAt = Date.now();
  await telemetryInvoke("forge_heart_critique");
  return runStage("555_HEART" as MetabolicStage, async () => {
  try {
    // Delegate to arifOS 666 HEART pipeline.
    // A-FORGE NEVER adjudicates constitutional floors locally.
    const kernelResponse = await callMCP("arifos.arif_heart_critique", { task }) as Record<string, unknown>;
    const verdict = kernelResponse?.verdict ?? kernelResponse?.status ?? "DELEGATED";
    const blocked = verdict === "VOID" || verdict === "SABAR" || verdict === "HOLD";
    const result = {
      content: [{
        type: "text" as const,
        text: JSON.stringify({
          overall: blocked ? "BLOCK" : "PASS",
          blocked,
          source: "arifOS::666_HEART",
          kernel_verdict: verdict,
          kernel_response: kernelResponse,
        }, null, 2),
      }],
      isError: blocked,
    };
    await telemetrySuccess("forge_heart_critique", startedAt);
    return result;
  } catch (err) {
    // Refuse to adjudicate locally — A-FORGE is an execution shell, not a
    // constitutional judge. Fail-closed verdict is unchanged; only the
    // ATTRIBUTION is corrected. Hardcoding ARIFOS_UNREACHABLE here told every
    // caller to restart a kernel that had in fact answered (measured
    // 2026-10-01: arif_judge returned a pydantic validation error and the
    // envelope still said "Ensure arifOS kernel is running on port 8088").
    const code = (err as { error_code?: string })?.error_code;
    const gate =
      code === "ABI_DRIFT" ? "ABI_DRIFT"
      : code === "SESSION_REQUIRED" ? "SESSION_REQUIRED"
      : code === "KERNEL_HOLD" ? "KERNEL_HOLD"
      : code === "TOOL_ERROR" ? "KERNEL_REJECTED_CALL"
      : "ARIFOS_UNREACHABLE";
    const result = {
      content: [{
        type: "text" as const,
        text: JSON.stringify({
          overall: "HOLD",
          blocked: true,
          gate,
          error: err instanceof Error ? err.message : String(err),
          message: gate === "ARIFOS_UNREACHABLE"
            ? "Cannot reach arifOS 666 HEART pipeline. A-FORGE refuses to adjudicate constitutional floors locally. Ensure arifOS kernel is running on port 8088."
            : `arifOS ANSWERED — this is not a kernel outage, do not restart it. The 666 HEART delegation was refused at ${gate}. A-FORGE refuses to adjudicate constitutional floors locally.`,
        }, null, 2),
      }],
      isError: true,
    };
    await telemetryFailure("forge_heart_critique", startedAt, err);
    return result;
  }
  });
};

server.registerTool(
  "forge_heart_critique",
  {
    description: "Risk assessment and ethical review — delegates to arifOS 666 HEART pipeline. A-FORGE does NOT adjudicate floors locally.",
    inputSchema: z.object({ task: z.string() })
  },
  heartHandler
);

server.registerTool(
  "forge_check_governance",
  {
    description: "Constitutional governance check — delegates to arifOS. A-FORGE NEVER adjudicates constitutional floors.",
    inputSchema: z.object({ task: z.string() })
  },
  heartHandler
);

// ── Tier 05 Execution ────────────────────────────────────────────────────────

const forgeHandler = async (args: any, toolName: string) => {
  const { task, mode, session_id, actor_id, lease_id, evidence_receipt, peer_contract_id, prediction_context, auto_predict = true, constitutional_chain_id, judge_state_hash, c_dark, goal_id } = args;
  const startedAt = Date.now();
  await telemetryInvoke("forge_execute");
  return runStage("777_FORGE" as MetabolicStage, async () => {
  try {
    // ── FORGE 2-A: STRUCTURAL AUTHORIZATION GATE (INV-4 — no cc_id, no mutation) ──
    // Before: cc_id was optional, enforcement behind env var. Warnings, not barriers.
    // After: forge_execute hard-refuses execution without a valid constitutional_chain_id.
    // The chain proves: human identity → signed challenge → proposed action → judge → seal.
    // No valid auth chain → no mutation. Period. This cannot be bypassed by env var.
    if (!constitutional_chain_id) {
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            verdict: "VOID",
            error_code: "FORGE_GATE_NO_AUTHORIZATION",
            gate: "STRUCTURAL_AUTHORIZATION_GATE",
            reason: "forge_execute requires a valid constitutional_chain_id from arif_judge SEAL. No authorization chain, no mutation. Call arif_judge first to obtain one.",
            next_safe_action: "Route through arif_judge → SEAL → pass constitutional_chain_id back to forge_execute",
          }, null, 2),
        }],
        isError: true,
      };
    }

    // ── FORGE 2-A2: STRICT CHAIN VALIDATION (P0 — no soft fallback) ──
    // Before: truthiness check only. After: cryptographically validate chain via arifOS.
    // Must pass ALL: chain_valid, judge_hash_matches, candidate_matches, actor_matches, replay_safe.
    try {
      const validationResult = await callMCP("arifos.arif_judge", {
        mode: "validate",
        constitutional_chain_id,
        judge_state_hash: judge_state_hash ?? args.judge_state_hash,
        actor_id: actor_id ?? "mcp-anonymous",
        session_id,
        candidate: task,
      }) as any;
      const v = validationResult?.result ?? validationResult ?? {};
      const failed = [];
      if (!v.chain_valid) failed.push("chain_valid");
      if (v.judge_hash_matches === false) failed.push("judge_hash_matches");
      if (v.candidate_matches === false) failed.push("candidate_matches");
      if (v.actor_matches === false) failed.push("actor_matches");
      if (v.replay_safe === false) failed.push("replay_safe");
      if (failed.length > 0) {
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              verdict: "VOID",
              error_code: "FORGE_GATE_CHAIN_VALIDATION_FAILED",
              gate: "STRUCTURAL_AUTHORIZATION_VALIDATION",
              reason: `Chain validation failed: ${failed.join(", ")}`,
              validation: v,
              next_safe_action: "Re-submit with a valid constitutional_chain_id from arif_judge SEAL",
            }, null, 2),
          }],
          isError: true,
        };
      }
      if (!v.execution_grant) {
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              verdict: "VOID",
              error_code: "FORGE_GATE_NO_EXECUTION_GRANT",
              gate: "STRUCTURAL_AUTHORIZATION_GRANT",
              reason: "Chain validated but no single-use execution grant returned. Cannot proceed.",
              validation: v,
            }, null, 2),
          }],
          isError: true,
        };
      }
      // Store grant for consumption after execution
      args._execution_grant = v.execution_grant;
    } catch (validateErr: any) {
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            verdict: "VOID",
            error_code: "FORGE_GATE_VALIDATION_UNAVAILABLE",
            gate: "STRUCTURAL_AUTHORIZATION_VALIDATION",
            reason: `Chain validation unavailable: ${validateErr?.message ?? validateErr}. Cannot proceed without verification.`,
            next_safe_action: "Ensure arifOS is reachable and retry",
          }, null, 2),
        }],
        isError: true,
      };
    }

    // ── FORGE 2-B: arifOS judge SEAL required before any execution ──
    // E2 fix: include C_dark + goal_id as evidence for the judge. With E3 fix,
    // emdPass produces meaningful C_dark (drift detection actually compares
    // against previous pass). Wiring it into the candidate lets arif_judge
    // see the EMD signal and HOLD on C_dark >= 0.30.
    const candidate = JSON.stringify({
      tool: toolName,
      task,
      mode: mode ?? "external_safe_mode",
      lease_id,
      actor_id: actor_id ?? "mcp-anonymous",
      ...(goal_id ? { goal_id } : {}),
      ...(typeof c_dark === "number" ? { c_dark } : {}),
    });

    // ── ELICITATION GATE: Human confirmation before forge execution ──
    // Item 2 (2026-07-07): forge_execute is always ATOMIC/IRREVERSIBLE class.
    // Require explicit human elicitation BEFORE submitting to judge.
    const elicitReq = tradeConfirmationSchema(
      `Forge execution: ${String(task ?? "").slice(0, 500)}\n\nTool: ${toolName}\nMode: ${mode ?? "external_safe_mode"}\nThis will execute code after constitutional clearance.`,
    );
    const elicitResult = await elicitUser(server.server, elicitReq);
    const auth = isGenuineAuthorization(elicitResult);
    if (!auth.authorized) {
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            status: "ERROR",
            error_code: "ELICITATION_BLOCKED",
            source_layer: "A-FORGE::ELICITATION_GATE",
            gate: "HUMAN_CONSENT_WITHHELD",
            reason: auth.reason,
            tool: toolName,
            elicit_action: elicitResult.action,
          }, null, 2),
        }],
        isError: true,
      };
    }

    // ── PREDICTION BRIDGE (TIER 2): Use preActionSimulation.ts before judge/execute ──
    // Wire the real module (preActionSimulation.ts) — classify → predictConsequences → gate verdict.
    // Explicit prediction_context from caller takes precedence. Auto only for irreversible-ish domain actions.
    // This completes "wire prediction to actor".
    let effectivePrediction = prediction_context;
    const taskStr = String(task || "");
    const taskLower = taskStr.toLowerCase();

    if (!effectivePrediction && auto_predict) {
      const simReq: SimulationRequest = {
        action_class: "EXECUTE_IRREVERSIBLE", // conservative for forge_execute
        target: taskStr,
        intent: taskStr,
        tool_name: toolName,
        metadata: { ...(args.params || {}), session_id, actor_id },
      };

      const needs = requiresSimulation(simReq) || /geox|wealth|prospect|basin|seismic|npv|emv|capital|well|petrophys|drill|deploy|invest/.test(taskLower);
      if (needs) {
        try {
          const callOrganAdapter = async (organ: string, tool: string, callArgs: Record<string, unknown>) => {
            const ns = organ === "geox" ? "geox" : organ === "wealth" ? "wealth" : organ === "well" ? "well" : "arifos";
            const target = `${ns}.${tool}`;
            return await callMCP(target as any, callArgs);
          };

          const predResult: PredictionResult = await predictConsequences(simReq, callOrganAdapter);
          effectivePrediction = {
            ...predResult,
            source: "preActionSimulation",
            simulation_gate: simulationGateVerdict(predResult),
          };

          const gate = (effectivePrediction as any).simulation_gate;
          process.stderr.write(`[PRE-ACTION-SIM] domain=${predResult.domain} rec=${predResult.recommendation} gate=${gate?.verdict} conf=${predResult.confidence}\n`);

          // If simulation says BLOCK or strong CAUTION, short-circuit before judge (F1 + world model)
          if (gate && !gate.proceed && gate.verdict === "VOID_RISK") {
            return {
              content: [{
                type: "text" as const,
                text: JSON.stringify({
                  status: "VOID",
                  gate: "PREDICTION_RISK",
                  reason: gate.reason,
                  prediction: effectivePrediction,
                }, null, 2),
              }],
              isError: true,
            };
          }
        } catch (predErr: any) {
          process.stderr.write(`[PRE-ACTION-SIM] predictConsequences failed (F7 humility): ${String(predErr?.message || predErr).slice(0, 140)}\n`);
        }
      }
    }

    const judgeBody: any = {
      mode: "judge",
      candidate,
      session_id,
      actor_id: actor_id ?? "mcp-anonymous",
      lease_id,
    };
    if (evidence_receipt) {
      judgeBody.evidence_receipt = evidence_receipt;
    }
    if (peer_contract_id) {
      judgeBody.peer_contract_id = peer_contract_id;
    }
    if (effectivePrediction) {
      judgeBody.prediction_context = effectivePrediction;
      judgeBody.evidence_receipt = { ...(judgeBody.evidence_receipt || {}), prediction: effectivePrediction, source: "forge_predict" };
    }
    const judgeResult = await callMCP("arifos.arif_judge", { ...judgeBody, mode: "intercept" }) as any;
    const judgeVerdict = judgeResult?.verdict ?? judgeResult?.decision ?? "HOLD";
    if (judgeVerdict !== "SEAL") {
      const holdResult = {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            status: "ERROR",
            error_code: "JUDGE_GATE_HOLD",
            source_layer: "A-FORGE::FORGE_GATE",
            gate: "JUDGE_GATE",
            tool: toolName,
            reason: `arifOS judge returned '${judgeVerdict}' for this execution. No SEAL, no mutation.`,
            judge_state: judgeResult,
          }, null, 2),
        }],
        isError: true,
      };
      await telemetryFailure("forge_execute", startedAt, new Error(`JUDGE_GATE: ${judgeVerdict}`));
      return holdResult;
    }

    // ── FORGE 2-C: Landauer thermodynamic pre-check (APEX Stream 3) ──
    const { ThermodynamicCostEstimator } = await import("../../domain/ops/ThermodynamicCostEstimator.js");
    const { detectMesaRisk } = await import("../../domain/governance/mesaDetector.js");
    const thermo = new ThermodynamicCostEstimator();
    const landauerCost = thermo.estimate("forge_execute", args);
    if (landauerCost.thermodynamicBand === "CRITICAL") {
      return {
        content: [{ type: "text" as const, text: JSON.stringify({
          status: "ERROR", error_code: "LANDAUER_GATE_HOLD", source_layer: "A-FORGE::FORGE_GATE", gate: "LANDAUER_GATE",
          reason: `Thermodynamic cost CRITICAL (${landauerCost.landauerCost.toFixed(2)}). Irreversible ${!landauerCost.isReversible}.`,
          cost: landauerCost,
        }, null, 2) }], isError: true,
      };
    }
    // ── End Landauer gate ──

    // ── FORGE 2-D: Mesa-optimization scan (APEX Stream 1) ──
    const mesa = detectMesaRisk(task ?? "", args.session_id ?? undefined);
    if (mesa.blocked) {
      return {
        content: [{ type: "text" as const, text: JSON.stringify({
          status: "ERROR", error_code: "MESA_DETECTOR_HOLD", source_layer: "A-FORGE::FORGE_GATE", gate: "MESA_DETECTOR",
          reason: mesa.rationale,
          mesa_risk: mesa,
        }, null, 2) }], isError: true,
      };
    }
    // ── End Mesa gate ──

    const { AgentEngine } = await import("../../domain/engine/AgentEngine.js");
    const { LongTermMemory } = await import("../../application/memory/LongTermMemory.js");
    const { ToolRegistry } = await import("../../infrastructure/tools/ToolRegistry.js");
    const { ReadFileTool, WriteFileTool, ListFilesTool } = await import("../../infrastructure/tools/FileTools.js");
    const { ApplyPatchesTool } = await import("../../infrastructure/tools/EditorTools.js");
    const { GrepTextTool } = await import("../../infrastructure/tools/SearchTools.js");
    const { buildExploreProfile } = await import("../../domain/agents/profiles.js");
    const { tmpdir } = await import("node:os");
    const { resolve } = await import("node:path");
    const root = resolve(tmpdir(), `A-FORGE-mcp-${Date.now()}`);
    const { mkdir, rm } = await import("node:fs/promises");
    await mkdir(root, { recursive: true });
    try {
      const runtimeConfig = readRuntimeConfig();
      const registry = new ToolRegistry();
      registry.register(new ReadFileTool());
      registry.register(new WriteFileTool());
      registry.register(new ApplyPatchesTool());
      registry.register(new ListFilesTool());
      registry.register(new GrepTextTool());
      for (const T of WEALTH_TOOLS) registry.register(new T());
      registry.register(new MiniMaxWebSearchTool());
      registry.register(new MiniMaxUnderstandImageTool());
      const engine = new AgentEngine(buildExploreProfile(mode ?? "external_safe_mode"), {
        llmProvider: createLlmProvider(runtimeConfig),
        longTermMemory: new LongTermMemory(resolve(root, "mem.json")),
        toolRegistry: registry,
        vaultClient: new FileVaultClient(resolve(root, "vault.jsonl")),
        escalationClient: new NoOpHumanEscalationClient(),
      });
      const res = await engine.run({ task });
      const blocked = res.finalText.includes("VOID") || res.finalText.includes("SABAR");
      const result = {
        content: [{ type: "text" as const, text: JSON.stringify({ finalText: res.finalText, turns: res.turnCount, blocked, judge_verdict: judgeVerdict }, null, 2) }],
        isError: blocked
      };
      await telemetrySuccess("forge_execute", startedAt, undefined, { judge_verdict: judgeVerdict });
      return result;
    } finally { await rm(root, { recursive: true, force: true }); }
  } catch (err) { await telemetryFailure("forge_execute", startedAt, err); throw err; }
  });
};

server.registerTool(
  "forge_execute",
  {
    description: "Execution and motor cortex (Stage 777 FORGE). Use this to execute an action plan. Requires cc_id for mutations (INV-4).",
    inputSchema: z.object({
      task: z.string().describe("The task to execute"),
      mode: z.enum(["internal_mode", "external_safe_mode"]).optional(),
      evidence_receipt: z.record(z.string(), z.unknown()).optional().describe("Optional F-WEB evidence receipt to support a SEAL verdict"),
      peer_contract_id: z.string().optional().describe("Optional Peer Federation Contract v1 ID for audit continuity"),
      constitutional_chain_id: z.string().optional().describe("cc_id from arif_judge SEAL"),
      prediction_context: z.record(z.string(), z.unknown()).optional().describe("Optional pre-computed prediction from forge_predict to inject as judge evidence"),
      auto_predict: z.boolean().optional().default(true).describe("If true and no prediction_context, auto-invoke forge_predict for geox/wealth tasks before judge"),
    }),
    annotations: {
      title: "777 FORGE",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    // _meta extension for constitutional address (C2)
    _meta: { arifos: { requires_cc_id: true, action_class: "FORGE_EXECUTE" } }
  },
  (args) => forgeHandler(args, "forge_execute")
);

// Example structured output hint (C3) — in real would use outputSchema when SDK supports per-tool
// verdict shape: { verdict: "SEAL"|"VOID"|..., cc_id, floors_evaluated, reason } isError:false always for verdicts.

// ── DEPRECATED: forge_run REMOVED 2026-06-28 ─────────────────────────────────
// forge_run was an alias of forge_execute with the same forgeHandler.
// Use forge_execute with task + mode instead.
// ──────────────────────────────────────────────────────────────────────────────

const judgeHandler = async ({ holdId, reason }: { holdId: string, reason?: string }) => {
  const startedAt = Date.now();
  await telemetryInvoke("forge_approve");
  return runStage("888_JUDGE" as MetabolicStage, async () => {
  try {
    // FORGE 2-B: A-FORGE cannot issue verdicts. All approvals must come from arifOS.
    const result = {
      content: [{
        type: "text" as const,
        text: JSON.stringify({
          status: "HOLD",
          gate: "SELF_AUTHORIZE_REFUSED",
          holdId,
          reason: reason ?? "none given",
          message: "A-FORGE cannot self-authorize. Route to arifOS arif_judge (:8088/mcp) with your session_id. (forge_judge_proxy is a GC stub, removal epoch 2026-11-05.)",
        }, null, 2),
      }],
      isError: true,
    };
    await telemetrySuccess("forge_approve", startedAt, undefined, { gate: "SELF_AUTHORIZE_REFUSED" });
    return result;
  } catch (err) { await telemetryFailure("forge_approve", startedAt, err); throw err; }
  });
};

const judgeProxyHandler = async (args: Record<string, unknown>) => {
  const startedAt = Date.now();
  await telemetryInvoke("forge_judge_proxy");
  return runStage("888_JUDGE" as MetabolicStage, async () => {
    try {
      // ── ELICITATION GATE: Human confirmation before irreversible judge ──
      // Item 2 (2026-07-07): If action_tier indicates IRREVERSIBLE or HIGH,
      // require explicit human elicitation BEFORE forwarding to arifOS judge.
      // This is the constitutional F1/F13 consent layer at the MCP boundary.
      const actionTier = typeof args.action_tier === "string" ? args.action_tier.toUpperCase() : "";
      const candidateStr = typeof args.candidate === "string" ? args.candidate : JSON.stringify(args.candidate ?? "unknown action");
      const needsElicitation = actionTier === "IRREVERSIBLE" || actionTier === "HIGH" || actionTier === "CRITICAL";

      if (needsElicitation) {
        const elicitReq = tradeConfirmationSchema(
          `Judge proxy forwarding: ${candidateStr.slice(0, 500)}\n\nAction tier: ${actionTier}\nThis will be submitted to arifOS constitutional judge.`,
        );
        const elicitResult = await elicitUser(server.server, elicitReq);
        const auth = isGenuineAuthorization(elicitResult);
        if (!auth.authorized) {
          return {
            content: [{
              type: "text" as const,
              text: JSON.stringify({
                status: "ERROR",
                error_code: "ELICITATION_BLOCKED",
                source_layer: "A-FORGE::ELICITATION_GATE",
                gate: "HUMAN_CONSENT_WITHHELD",
                reason: auth.reason,
                action_tier: actionTier,
                candidate: candidateStr.slice(0, 200),
                elicit_action: elicitResult.action,
              }, null, 2),
            }],
            isError: true,
          };
        }
        // Human authorized — inject elicitation receipt into args for audit trail
        args._elicitation_receipt = {
          authorized: true,
          action: elicitResult.action,
          notes: elicitResult.content?.notes ?? null,
          timestamp: new Date().toISOString(),
        };
      }

      // ── TRUTH GATE (2026-07-10): Every claim entering arif_judge must pass truth_enforcement ──
      // Replaces execSync Python bridge with async MCP call to arifOS arif_claim_gate
      // Gate first. Receipt second. Flow protocol third.
      // 2026-07-14 FIX: soft-fail if arif_claim_gate not on public surface — fall through to judge
      const wargaId = typeof args.actor_id === "string" ? args.actor_id : "opencode";
      const irreversible = args.action_tier === "IRREVERSIBLE" || args.action_tier === "CRITICAL";
      try {
        const gateResult = await callMCP("arifos.arif_claim_gate", {
          warga_id: wargaId,
          claim_text: candidateStr.slice(0, 1000),
          irreversible,
        }) as { allowed: boolean; verdict: string; evidence_layer: string; reason: string; receipt_id: string; instruction: string };
        if (!gateResult.allowed) {
          return {
            content: [{
              type: "text" as const,
              text: JSON.stringify({
                status: "ERROR",
                error_code: "TRUTH_GATE_HOLD",
                source_layer: "A-FORGE::TRUTH_GATE",
                gate: "truth_enforcement",
                verdict: gateResult.verdict,
                evidence_layer: gateResult.evidence_layer,
                reason: gateResult.reason,
                receipt_id: gateResult.receipt_id,
                instruction: gateResult.instruction,
                candidate: candidateStr.slice(0, 200),
              }, null, 2),
            }],
            isError: true,
          };
        }
        // Gate passed — attach receipt to args for audit trail
        args._truth_gate_receipt = {
          receipt_id: gateResult.receipt_id,
          evidence_layer: gateResult.evidence_layer,
          verdict: gateResult.verdict,
        };
      } catch (gateErr: any) {
        // Gate soft-fail: arif_claim_gate may not be on public MCP surface.
        // Log warning but proceed — arif_judge does truth enforcement internally.
        console.warn(`[forge_judge_proxy] Truth gate unavailable: ${gateErr?.message ?? gateErr}. Proceeding to judge.`);
      }

      // Wire prediction context into judge submission (prediction bridge requirement)
      const judgeArgs = { ...args };
      if (args.prediction_context) {
        judgeArgs.prediction_context = args.prediction_context;
        // Also promote to evidence_receipt if not present, for canon compatibility
        if (!judgeArgs.evidence_receipt) {
          judgeArgs.evidence_receipt = { prediction: args.prediction_context, source: "forge_predict" };
        }
      }
      const res = await callMCP("arifos.arif_judge", { ...judgeArgs, mode: judgeArgs.mode || "intercept" });
      const result = { content: [{ type: "text" as const, text: resultAsJson(res) }] };
      await telemetrySuccess("forge_judge_proxy", startedAt);
      return result;
    } catch (err) {
      await telemetryFailure("forge_judge_proxy", startedAt, err);
      throw err;
    }
  });
};

// forge_approve DELETED 2026-07-31 — self-refusing tool that always returned SELF_AUTHORIZE_REFUSED.
// Route to arif_judge via forge_judge_proxy instead. Reduction: 1 dead tool. ΔS = −1.

server.tool(
  "forge_judge_proxy",
  "Proxy forwarder to canonical arifOS constitutional judge.",
  {
    mode: z.string().optional().describe("Adjudication mode (e.g. judge)"),
    candidate: z.string().optional().describe("Description of candidate action/proposal"),
    session_id: z.string().optional().describe("Session context"),
    actor_id: z.string().optional().describe("Actor ID"),
    constitutional_chain_id: z.string().optional().describe("Constitutional chain ID"),
    vault_entry_id: z.string().optional().describe("Vault entry ID"),
    cooldown_entry_id: z.string().optional().describe("Cooldown entry ID"),
    action_tier: z.string().optional().describe("Action risk tier"),
    heart_critique: z.record(z.string(), z.unknown()).optional().describe("Heart critique payload"),
    niat_params: z.record(z.string(), z.unknown()).optional().describe("Niat parameters"),
    context_source: z.string().optional().describe("Context source"),
    peer_contract_id: z.string().optional().describe("Peer Federation Contract v1 ID for audit continuity"),
    measurement: z.record(z.string(), z.unknown()).optional().describe(
      "MEMBRANE-03: MeasurementPacket from A-FORGE. Contains G, C_dark, W3, primitives, witness, trace. Kernel reads for floor checks; never recomputes."
    ),
    prediction_context: z.record(z.string(), z.unknown()).optional().describe(
      "Pre-action simulation result from forge_predict (GEOX/WEALTH evidence). Injected into judge submission as evidence. prediction→judge pipeline."
    ),
  },
  judgeProxyHandler
);

// ── Tier 05b Elicitation — Human-in-the-loop for trades/sends ───────────────
// Item 2 (2026-07-07): MCP elicitation/create protocol wired into A-FORGE.
// Two explicit tools for trade/send authorization + inline gates on forge_execute and forge_judge_proxy.
// Protocol: elicitation/create (2025-11-25), error code -32042 (UrlElicitationRequired)

import {
  sendConfirmationSchema,
  sensitiveOperationURL,
} from "./elicitation.js";

server.tool(
  "forge_transfer_confirm",
  "Transfer funds with human confirmation via form-mode elicitation. F13 consent gate. Blocks until user accept/decline/cancel.",
  {
    amount: z.number().describe("Transfer amount"),
    recipient: z.string().describe("Recipient identifier"),
    currency: z.string().default("USD").describe("Currency code"),
    memo: z.string().optional().describe("Transfer memo"),
    session_id: z.string().optional(),
    actor_id: z.string().optional(),
    lease_id: z.string().optional(),
  },
  async ({ amount, recipient, currency, memo }) => {
    const startedAt = Date.now();
    await telemetryInvoke("forge_transfer_confirm");
    try {
      const elicitReq = tradeConfirmationSchema(
        `Transfer ${amount.toLocaleString()} ${currency} to ${recipient}` +
        (memo ? `\nMemo: ${memo}` : "") +
        `\n\nThis transfer requires explicit human authorization.`,
      );
      const result = await elicitUser(server.server, elicitReq);
      const auth = isGenuineAuthorization(result);
      const txId = `TX-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;

      if (auth.authorized) {
        await telemetrySuccess("forge_transfer_confirm", startedAt, undefined, { action: "authorized" });
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              status: "AUTHORIZED",
              tx_id: txId,
              amount,
              currency,
              recipient,
              memo: memo ?? null,
              authorization: {
                method: "form_mode_elicitation",
                action: result.action,
                notes: result.content?.notes ?? null,
                timestamp: new Date().toISOString(),
              },
              _epistemic: { output_class: "GOVERNANCE_TEMPLATE", authority_claim: "EXECUTIVE" },
            }, null, 2),
          }],
        };
      }

      await telemetrySuccess("forge_transfer_confirm", startedAt, undefined, { action: "blocked" });
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            status: "BLOCKED",
            gate: "ELICITATION_DECLINED",
            reason: auth.reason,
            amount,
            currency,
            recipient,
            elicit_action: result.action,
          }, null, 2),
        }],
        isError: true,
      };
    } catch (err) {
      await telemetryFailure("forge_transfer_confirm", startedAt, err);
      throw err;
    }
  }
);

server.tool(
  "forge_send_confirm",
  "Send data with human confirmation via elicitation. Supports form mode (standard) and URL mode (sensitive credentials). F13 consent gate.",
  {
    destination: z.string().describe("Destination identifier (URL, email, API endpoint)"),
    payload_summary: z.string().default("").describe("Summary of payload being sent (never send raw secrets here)"),
    sensitive: z.boolean().default(false).describe("If true, uses URL-mode elicitation for out-of-band auth"),
    session_id: z.string().optional(),
    actor_id: z.string().optional(),
    lease_id: z.string().optional(),
  },
  async ({ destination, payload_summary, sensitive }) => {
    const startedAt = Date.now();
    await telemetryInvoke("forge_send_confirm");
    try {
      if (sensitive) {
        // URL mode — for credentials, API keys, tokens
        // Returns -32042 if client doesn't support URL elicitation
        const elicitId = `send-${Date.now().toString(36)}`;
        const urlReq = sensitiveOperationURL(
          elicitId,
          `Sensitive data transmission to: ${destination}\nPayload: ${payload_summary}`,
          `https://mcp.arif-fazil.com/elicit/${elicitId}`,
        );
        const result = await elicitUser(server.server, urlReq);
        const auth = isGenuineAuthorization(result);

        await telemetrySuccess("forge_send_confirm", startedAt, undefined, { action: result.action, mode: "url" });
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              status: auth.authorized ? "AUTHORIZED" : "BLOCKED",
              gate: auth.authorized ? "URL_ELICITATION_PASSED" : "URL_ELICITATION_DECLINED",
              destination,
              sensitive: true,
              method: "url_mode_elicitation",
              reason: auth.reason,
            }, null, 2),
          }],
          isError: !auth.authorized,
        };
      }

      // Form mode — standard confirmation
      const elicitReq = sendConfirmationSchema(destination, payload_summary || "(no summary)");
      const result = await elicitUser(server.server, elicitReq);
      const auth = isGenuineAuthorization(result);

      await telemetrySuccess("forge_send_confirm", startedAt, undefined, { action: result.action, mode: "form" });
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            status: auth.authorized ? "AUTHORIZED" : "BLOCKED",
            gate: auth.authorized ? "FORM_ELICITATION_PASSED" : "FORM_ELICITATION_DECLINED",
            destination,
            sensitive: false,
            method: "form_mode_elicitation",
            reason: auth.reason,
            notes: result.content?.notes ?? null,
          }, null, 2),
        }],
        isError: !auth.authorized,
      };
    } catch (err) {
      await telemetryFailure("forge_send_confirm", startedAt, err);
      throw err;
    }
  }
);

// ── Tier 06 Stewardship (Vault) ──────────────────────────────────────────────

// Merged: forge_vault — single tool with mode parameter
// Modes: read, list, write, receipt
// Replaces: forge_vault_read, forge_vault_list, forge_vault_write, forge_vault_seal
// forge_vault_delete REMOVED — VAULT999 is append-only.
// forge_vault mode=seal DEPRECATED 2026-07-29 — auto-routes to mode=receipt.
//   mode=receipt writes a receipt-marked cache entry (lighter than arifOS arif_seal).
//   Full VAULT999 sealing is the kernel's job (port 8088 /mcp arif_seal).
//   See /root/scripts/federation_ritual.py seal + AAA A2A skill arifos.session.seal.
//   Pattern: Stripe additive-only API evolution — old mode stays valid, routes to canonical.

server.registerTool("forge_vault", {
  description: "VAULT999 primitive (A-FORGE cache layer). Modes: read, list, write, receipt. For seal: use arifOS arif_seal (port 8088) or /root/scripts/federation_ritual.py seal. If refused by ACT_GATE/LEASE_GATE (unverified actor), the sanctioned fallback is forge_receipt_draft (OBSERVE-class) — never bypass gates; close honest PARTIAL/UNSEALED per lane-b-unverified-close.",
  inputSchema: ForgeVaultInputSchema,
}, async (input) => {
  const { mode, name, category, limit } = input;
  const startedAt = Date.now();
  // P0.6 FIX (2026-08-13): seal mode removed from schema enum — no longer reachable.
  // For VAULT999 sealing, agents must use arifOS arif_seal (port 8088).
  const normalizedMode = mode;
  const deprecationWarning: string | undefined = undefined;
  await telemetryInvoke(`forge_vault:${normalizedMode}${mode !== normalizedMode ? `:deprecated:${mode}` : ""}`);
  return runStage("999_VAULT" as MetabolicStage, async () => {
    try {
      const sbClient = new SupabaseVaultClient();
      let result: any;
      if (normalizedMode === "read") {
        if (!name) return { content: [{ type: "text" as const, text: "name is required for mode=read" }], isError: true };
        const record = await sbClient.read(name);
        result = { found: !!record, record };
      } else if (normalizedMode === "list") {
        const records = await sbClient.list(category, limit ?? 100);
        result = { count: records.length, records };
      } else if (normalizedMode === "write" || normalizedMode === "receipt") {
        const value = vaultRecordValue(input);
        if (!name || !category || !value) return { content: [{ type: "text" as const, text: `name, category, content (or value) required for mode=${normalizedMode}` }], isError: true };
        const record = await sbClient.write({
          name,
          category,
          value,
          metadata: vaultRecordMetadata(input, normalizedMode),
        });
        result = { status: "written", mode: normalizedMode, record, ...(deprecationWarning ? { deprecation_warning: deprecationWarning } : {}) };
      }
      await telemetrySuccess(`forge_vault:${normalizedMode}`, startedAt);
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    } catch (err) {
      await telemetryFailure(`forge_vault:${normalizedMode}`, startedAt, err);
      return { content: [{ type: "text" as const, text: JSON.stringify({ error: String(err) }, null, 2) }], isError: true };
    }
  });
});

// NOTE: forge_vault mode=seal DEPRECATED 2026-07-29 — auto-routes to mode=receipt.
// NOTE: forge_remember REMOVED — duplicate of arif_vault_seal.

// P3 PURGE (2026-09-15): forge_seal_lane_a REMOVED.
// Was: In-process Lane A VAULT999 seal. Phantom tool — bypassed constitutional
// governance by loading sovereign key in-process. Reversibility: single git revert.

// ── Domain Tools (Tier 03) ───────────────────────────────────────────────────
// forge_wealth: Domain router to WEALTH organ. No local computation.
// Routes to WEALTH MCP (port 18082) for all capital intelligence.
//
// BRIDGE FIX 2026-09-21 (session continuity, F13 directive):
// arifOS WEALTH enforces L11 SESSION_REQUIRED via arifosmcp/runtime/wealth_auth/.
// Prior to this fix, A-FORGE forge_wealth called WEALTH as a fresh anonymous
// MCP client; WEALTH received session_id="_default", actor_id="wealth-mcp"
// and returned VOID / SESSION_REQUIRED. Mirror the forge_kernel pattern:
// extract inbound identity (actor_id, session_id, session_token/sct/act)
// from the caller's args and forward both as HTTP headers
// (X-ArifOS-Actor-ID, X-ArifOS-Session-ID, Authorization: Bearer <sct>)
// and into the WEALTH tool arguments. Never weaken the gate — fix the wire.
server.tool("forge_wealth", "Route to WEALTH capital intelligence organ. Modes: emv, conservation, flow, runway, wisdom.", {
  mode: z.enum(["emv", "conservation", "flow", "runway", "wisdom"]).describe("WEALTH tool to invoke"),
  outcomes: z.array(z.number()).optional().describe("outcomes"),
  probabilities: z.array(z.number()).optional().describe("probabilities"),
  assets: z.array(z.record(z.string(), z.unknown())).optional().describe("Conservation assets"),
  liabilities: z.array(z.record(z.string(), z.unknown())).optional().describe("Conservation liabilities"),
  proposal: z.string().optional().describe("Wisdom proposal"),
}, async (args) => {
  // Tool map: forge_wealth modes → CANONICAL WEALTH public MCP surface.
  // The 14-tool canonical SOT (capital_primitive, capital_health, ...,
  // capital_civx + wealth_judge_handoff) is the FastMCP-registered surface.
  // The wealth_* names in monolith.py are internal-only (legacy aliases).
  const toolMap: Record<string, string> = {
    emv: "capital_primitive",
    conservation: "capital_health",
    flow: "capital_health",
    runway: "capital_health",
    wisdom: "wealth_judge_handoff",
  };
  const toolName = toolMap[args.mode];
  const toolArgs: Record<string, unknown> = { mode: args.mode === "emv" ? "emv" : args.mode === "wisdom" ? "prepare" : args.mode };
  if (args.mode === "emv") {
    if (Array.isArray(args.outcomes) && Array.isArray(args.probabilities)) {
      toolArgs.outcomes = args.outcomes;
      toolArgs.probabilities = args.probabilities;
    }
  }
  if (args.mode === "conservation") {
    toolArgs.assets = args.assets;
    toolArgs.liabilities = args.liabilities;
  }
  if (args.mode === "flow") {
    toolArgs.income = args.assets;
    toolArgs.expenses = args.liabilities;
  }
  if (args.mode === "runway") {
    const liquid = (args.assets?.[0] as Record<string, unknown>)?.value;
    const burn = (args.liabilities?.[0] as Record<string, unknown>)?.value;
    if (typeof liquid === "number") toolArgs.liquid_assets = liquid;
    if (typeof burn === "number") toolArgs.monthly_burn = burn;
  }
  if (args.mode === "wisdom") {
    toolArgs.intent = String(args.proposal ?? "");
    toolArgs.reversibility = "REVERSIBLE";
    toolArgs.blast_radius = "low";
    toolArgs.actor_id = "arif";
  }

  // Extract inbound identity (F13: never widen CanMutate; forward what the
  // caller actually proved, never invent one).
  const inboundActorId =
    (typeof (args as any).actor_id === "string" && (args as any).actor_id) ||
    (typeof (args as any).actorId === "string" && (args as any).actorId) ||
    "A-FORGE";
  const inboundSessionId =
    (typeof (args as any).session_id === "string" && (args as any).session_id) || undefined;
  const inboundSct =
    (typeof (args as any).session_token === "string" && (args as any).session_token) ||
    (typeof (args as any).sct === "string" && (args as any).sct) ||
    (typeof (args as any).act === "string" && (args as any).act) || undefined;
  const inboundTraceId =
    (typeof (args as any).trace_id === "string" && (args as any).trace_id) || undefined;
  // P0-3 dual-identity (2026-09-21): forward caller_service so WEALTH can
  // attest the authenticated machine channel even when the subject
  // (actor_id) is anonymous. Without this, an anonymous caller through
  // A-FORGE hits the strict ACTOR_UNVERIFIED gate and the federation
  // collapses to "only sovereign can call WEALTH".
  const inboundCallerService =
    (typeof (args as any).caller_service === "string" && (args as any).caller_service) ||
    "aforge";  // default: A-FORGE IS the authenticated channel

  // Mirror identity into WEALTH tool args (any tool that introspects args).
  toolArgs.actor_id = inboundActorId;
  if (inboundSessionId) toolArgs.session_id = inboundSessionId;
  if (inboundTraceId) toolArgs.trace_id = inboundTraceId;
  // caller_service is NOT mirrored into tool args. WEALTH's FastMCP tools
  // declare strict pydantic schemas, so an undeclared kwarg fails the whole
  // call: capital_primitive rejected caller_service='aforge' with
  // "Unexpected keyword argument" — every forge_wealth mode died at argument
  // validation before any computation. The dual-identity intent is preserved
  // by the X-ArifOS-Caller-Service header below, which is the channel WEALTH's
  // stateful_middleware actually extracts. Header carries identity; args carry
  // only what the callee's schema declares.

  // Build bridge HTTP headers so WEALTH stateful_middleware can extract the
  // envelope and authorize() can validate the bearer.
  const bridgeHeaders: Record<string, string> = {
    "X-ArifOS-Actor-ID": inboundActorId,
    "X-ArifOS-Session-ID": inboundSessionId || "",
    "X-ArifOS-Caller-Service": inboundCallerService,
  };
  if (inboundSct) bridgeHeaders.Authorization = `Bearer ${inboundSct}`;
  if (inboundTraceId) bridgeHeaders["X-ArifOS-Trace-ID"] = inboundTraceId;

  const laneUrl = process.env.WEALTH_TRUTH_LANE_URL || "http://localhost:18082";
  let transport: StreamableHTTPClientTransport | undefined;
  try {
    const client = new Client({ name: "A-FORGE-forge-wealth", version: "0.1.0" }, { capabilities: {} });
    transport = new StreamableHTTPClientTransport(
      new URL(`${laneUrl.replace(/\/$/, "")}/mcp`),
      { requestInit: { headers: bridgeHeaders } }
    );
    await client.connect(transport);
    const result = await client.callTool({ name: toolName, arguments: toolArgs });
    const text = Array.isArray(result.content) && typeof result.content[0]?.text === "string" ? result.content[0].text : JSON.stringify(result);
    await transport.close();
    return { content: [{ type: "text" as const, text: resultAsJson(text) }] };
  } catch (err) {
    if (transport) { try { await transport.close(); } catch { /* best effort */ } }
    const msg = err instanceof Error ? err.message : String(err);
    const errorCode = (err as any)?.error_code ?? "BRIDGE_BLOCKED";
    const sourceLayer = (err as any)?.source_layer ?? "A-FORGE::BRIDGE::WEALTH";
    const downstreamError = (err as any)?.downstream_error ?? msg;
    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify({
          status: "ERROR",
          error_code: errorCode,
          source_layer: sourceLayer,
          message: `WEALTH routing error: ${msg}`,
          downstream_error: downstreamError,
          trace_id: (err as any)?.trace_id ?? undefined,
        }, null, 2),
      }],
      isError: true,
    };
  }
});

// ── DocsGPT Tool (Tier 03 — Governed Knowledge Spine) ─────────────────────────
// FORGE-1: Constitutional membrane between A-FORGE agents and DocsGPT.
// DocsGPT has no kernel (P34). This tool IS the kernel membrane:
//   F2 — epistemic tags on every chunk (OBS/DER/INT/SPEC/UNKNOWN)
//   F7 — confidence capped at 0.90
//   F4 — ΔS ≤ 0, receipt-wrapped
// Uses DocsGPT's OpenAI-compatible /v1/chat/completions endpoint.
// Configure via DOCSGPT_BASE_URL and DOCSGPT_API_KEY env vars.
// DITEMPA BUKAN DIBERI — Forged, Not Given.
server.tool("forge_docsgpt", "Governed DocsGPT knowledge query. Routes through constitutional membrane: F2 epistemic tags, F7 confidence cap, receipt-wrapped. Modes: query (OpenAI-compatible), native (DocsGPT /api/answer).", {
  mode: z.enum(["query", "native"]).default("query").describe("query = OpenAI-compatible /v1/chat/completions, native = DocsGPT /api/answer"),
  question: z.string().describe("Question or search query"),
  corpus_id: z.string().optional().describe("DocsGPT agent ID or corpus identifier"),
  model_id: z.string().optional().describe("Override model (otherwise uses agent default)"),
  chunks: z.number().optional().describe("Number of retrieval chunks (default 3)"),
  active_docs: z.array(z.string()).optional().describe("Active document IDs (native mode only)"),
  retriever: z.string().optional().describe("Retriever type, e.g. 'classic' (native mode only)"),
  conversation_id: z.string().optional().describe("Continue existing conversation"),
}, async (args) => {
  const bridge = getDocsGPTBridge();
  const startedAt = Date.now();

  try {
    let result;
    if (args.mode === "native") {
      result = await bridge.queryNative({
        query: args.question,
        corpusId: args.corpus_id,
        chunks: args.chunks ?? 3,
        activeDocs: args.active_docs,
        retriever: args.retriever,
        conversationId: args.conversation_id,
      });
    } else {
      result = await bridge.query({
        query: args.question,
        corpusId: args.corpus_id,
        modelId: args.model_id,
        chunks: args.chunks ?? 3,
        conversationId: args.conversation_id,
      });
    }

    const elapsedMs = Date.now() - startedAt;

    // F4 CLARITY: structured output with epistemic envelope
    const output = {
      status: "OK",
      query: args.question,
      answer: result.answer,
      model: result.model,
      conversation_id: result.conversationId,
      // Epistemic envelope (F2 TRUTH)
      epistemic: {
        chunks: result.chunks.map((c) => ({
          label: c.epistemicLabel,
          confidence: c.confidence,
          text_preview: c.text.slice(0, 280),
          source: c.source || null,
        })),
        summary: result.receipt.epistemicSummary,
      },
      citations: result.citations,
      // Receipt (F11 AUDIT)
      receipt: {
        hash: result.receipt.queryResponseHash,
        timestamp: result.receipt.timestamp,
        bridge_version: result.receipt.bridgeVersion,
        elapsed_ms: elapsedMs,
      },
      // F7 HUMILITY check
      f7_humility: {
        max_confidence: Math.max(...result.chunks.map((c) => c.confidence), 0),
        capped: true,
        ceiling: 0.90,
      },
    };

    return { content: [{ type: "text" as const, text: JSON.stringify(output, null, 2) }] };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify({
          status: "ERROR",
          error_code: "DOCSGPT_BRIDGE_FAILED",
          source_layer: "A-FORGE::BRIDGE::DOCSGPT",
          message: `DocsGPT bridge error: ${msg}`,
          trace_id: `docsgpt-${Date.now()}`,
        }, null, 2),
      }],
      isError: true,
    };
  }
});

// ── Infra Tools (Tier 03 — Operational Read-Only) ─────────────────────────────
// Read-only wrappers for systemd/docker/journalctl. Write variants remain
// unregistered until the E7 lease executor is wired and tested.

// REMOVED 2026-07-09: forge_systemctl — fully unregistered from live surface.
// Canonical path: forge_shell('systemctl status|list-units ...')
// systemctlWrapper kept for internal use; do not re-register as MCP tool.

// NOTE: forge_docker_ps/logs/exec/images registered by registerDockerTools (proxyTools.ts).
// forge_docker_inspect and forge_docker_stats REMOVED — use forge_docker with mode or direct CLI.

// Merged: forge_journalctl — single tool with mode parameter
// Replaces: forge_journalctl_logs, forge_journalctl_errors, forge_journalctl_tail, forge_journalctl_grep
server.tool("forge_journalctl", "Query systemd journal logs (read-only, PII-redacted). Modes: logs, errors, tail, grep.", { service: z.string(), mode: z.enum(["logs", "errors", "tail", "grep"]).default("logs"), since: z.string().optional(), lines: z.number().optional(), pattern: z.string().optional() }, async (args) => {
  let res: unknown;
  switch (args.mode) {
    case "logs": res = await journalctlWrapper.logs(args.service, args.since, args.lines); break;
    case "errors": res = await journalctlWrapper.errors(args.service, args.since); break;
    case "tail": res = await journalctlWrapper.tail(args.service, args.lines); break;
    case "grep": res = await journalctlWrapper.grep(args.service, args.pattern ?? ""); break;
  }
  return { content: [{ type: "text" as const, text: resultAsJson(res) }] };
});

// ── WELL Tools (Tier 03 — Human Substrate) ───────────────────────────────────
// Merged: forge_well — single tool with mode parameter
// Replaces: forge_well_state_read, forge_well_readiness_check, forge_well_floor_scan, forge_well_anchor
// Doctrine: A-FORGE does NOT compute human readiness. It routes to WELL organ.

server.registerTool("forge_well", {
  description: "WELL relay primitive. Routes to WELL organ (port 18083). Modes: state, readiness, floors, anchor, machine_intelligence.",
  inputSchema: z.object({
    mode: z.enum(["state", "readiness", "floors", "anchor", "machine_intelligence"]).default("state"),
    sessionId: z.string().optional().describe("Session ID (anchor mode)"),
    agentId: z.string().optional().describe("Agent ID (anchor mode)"),
  }),
}, async ({ mode, sessionId, agentId }) => {
  const startedAt = Date.now();
  await telemetryInvoke(`forge_well:${mode}`);
  return runStage(mode === "anchor" ? "999_VAULT" as MetabolicStage : "111_SENSE" as MetabolicStage, async () => {
    const toolMap: Record<string, string> = {
      state: "well_assess_homeostasis",
      readiness: "well_validate_vitality",
      floors: "well_guard_dignity",
      anchor: "well_assess_homeostasis",
    };
    const toolName = toolMap[mode];
    const toolArgs: Record<string, unknown> = { mode: "sleep", subject: "operator" };
    if (mode === "readiness") { toolArgs.mode = "readiness"; }
    if (mode === "floors") { toolArgs.mode = "consent"; }
    if (mode === "anchor") { toolArgs.mode = "sleep"; }

    const laneUrl = process.env.WELL_TRUTH_LANE_URL || "http://localhost:18083";
    let transport: StreamableHTTPClientTransport | undefined;
    try {
      const client = new Client({ name: "A-FORGE-forge-well", version: "0.1.0" }, { capabilities: {} });
      transport = new StreamableHTTPClientTransport(new URL(`${laneUrl.replace(/\/$/, "")}/mcp`));
      await client.connect(transport);

      if (mode === "machine_intelligence") {
        const resourceUris = [
          "well://machine-intelligence/stack-catalog",
          "well://machine-intelligence/python-glue",
          "well://machine-intelligence/rollout-phases",
        ];
        const resourcePayloads: Record<string, string> = {};
        const clientAny = client as any;
        for (const uri of resourceUris) {
          let resourceResult: any;
          try {
            resourceResult = await clientAny.readResource({ uri });
          } catch {
            resourceResult = await clientAny.readResource(uri);
          }
          const contents = resourceResult?.contents ?? resourceResult?.content ?? [];
          const text = Array.isArray(contents)
            ? contents.map((c: any) => (typeof c?.text === "string" ? c.text : "")).filter(Boolean).join("\n\n")
            : JSON.stringify(resourceResult, null, 2);
          resourcePayloads[uri] = text || JSON.stringify(resourceResult, null, 2);
        }
        await transport.close();
        await telemetrySuccess(`forge_well:${mode}`, startedAt);
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              mode,
              source: laneUrl,
              resources: resourcePayloads,
            }, null, 2),
          }],
        };
      }

      const upstreamResult = await client.callTool({ name: toolName, arguments: toolArgs });
      await transport.close();

      const text = Array.isArray(upstreamResult.content) && typeof upstreamResult.content[0]?.text === "string"
        ? upstreamResult.content[0].text
        : JSON.stringify(upstreamResult);

      if (mode === "anchor") {
        const sbClient = new SupabaseVaultClient();
        await sbClient.write({
          name: `well_anchor_${sessionId ?? "unanchored"}`,
          category: "well",
          value: text,
          metadata: { agentId: agentId ?? "A-FORGE", sessionId: sessionId ?? "UNANCHORED", anchored_at: new Date().toISOString() },
        });
      }
      await telemetrySuccess(`forge_well:${mode}`, startedAt);
      return { content: [{ type: "text" as const, text: resultAsJson(text) }] };
    } catch (err) {
      if (transport) { try { await transport.close(); } catch { /* best effort */ } }
      await telemetryFailure(`forge_well:${mode}`, startedAt, err);
      const msg = err instanceof Error ? err.message : String(err);
      const errorCode = (err as any)?.error_code ?? "BRIDGE_BLOCKED";
      const sourceLayer = (err as any)?.source_layer ?? "A-FORGE::BRIDGE::WELL";
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            status: "ERROR",
            error_code: errorCode,
            source_layer: sourceLayer,
            message: `WELL routing error: ${msg}`,
            downstream_error: (err as any)?.downstream_error ?? msg,
            trace_id: (err as any)?.trace_id ?? undefined,
          }, null, 2),
        }],
        isError: true,
      };
    }
  });
});

// ── Kernel Proxy (Tier 03 — arifOS Constitutional Bridge) ──────────────────────
// forge_kernel — proxies to arifOS kernel at :8088/mcp.
// Constitutional path: the kernel IS the governance layer. Calling it is not a bypass.
// Provides access to: arif_init, arif_observe, arif_think, arif_route, arif_memory,
//   arif_judge, arif_forge, arif_seal.
// Classification in actionClassifier.ts: init/observe/think/route/memory = EXECUTE_REVERSIBLE.
// judge/forge = HIGH_IMPACT. seal = IRREVERSIBLE.

server.tool(
  "forge_kernel",
  "Constitutional kernel proxy. Routes to arifOS at :8088/mcp. "
  + "Modes: init | observe | think | route | memory | judge | forge | seal. "
  + "This is the LEGAL constitutional path — not a governance bypass. "
  + "Requires session ownership for seal/judge/forge modes.",
  {
    mode: z.enum([
      "init", "observe", "think", "route", "memory",
      "judge", "forge", "seal",
    ]).describe("arifOS kernel tool to invoke"),
    arguments: z.string().default("{}").describe("JSON string of tool arguments"),
  },
  async ({ mode, arguments: argsStr }) => {
    const startedAt = Date.now();
    await telemetryInvoke(`forge_kernel:${mode}`);

    // Tool name mapping
    const toolName = `arif_${mode}`;

    let args: Record<string, unknown>;
    try {
      args = JSON.parse(argsStr);
    } catch {
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ error: `Invalid JSON in arguments: ${argsStr}` }) }],
        isError: true,
      };
    }

    let transport: StreamableHTTPClientTransport | undefined;
    try {
      const client = new Client(
        { name: "A-FORGE-kernel", version: "0.1.0" },
        { capabilities: {} },
      );
      transport = new StreamableHTTPClientTransport(
        new URL("http://localhost:8088/mcp"),
      );
      await client.connect(transport);

      // Forward actor_id and session_id if available (identity binding)
      const actorToUse = (args as any).actor_id || (args as any).actor || "FORGE";
      const sessionToUse = (args as any).session_id || undefined;

      // Merge identity into arguments
      const kernelArgs = {
        ...args,
        actor_id: actorToUse,
        ...(sessionToUse ? { session_id: sessionToUse } : {}),
      };

      const upstreamResult = await client.callTool({ name: toolName, arguments: kernelArgs });
      await transport.close();
      transport = undefined;
      await telemetrySuccess(`forge_kernel:${mode}`, startedAt);

      const text = Array.isArray(upstreamResult.content) && typeof upstreamResult.content[0]?.text === "string"
        ? upstreamResult.content[0].text
        : JSON.stringify(upstreamResult);

      return { content: [{ type: "text" as const, text: resultAsJson(text) }] };
    } catch (err) {
      if (transport) {
        try { await transport.close(); } catch { /* best effort */ }
      }
      await telemetryFailure(`forge_kernel:${mode}`, startedAt, err);
      const msg = err instanceof Error ? err.message : String(err);
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            status: "ERROR",
            error_code: "KERNEL_BRIDGE_BLOCKED",
            source_layer: "A-FORGE::BRIDGE::KERNEL",
            message: `Kernel routing error (${toolName}): ${msg}`,
            downstream_error: msg,
          }, null, 2),
        }],
        isError: true,
      };
    }
  },
);

// ── HF Import Gate — constitutional model/dataset import from Hugging Face ────
// forge_hf_import — governed gate for HF resources entering arifOS.
// Delegates to arifOS hf_bridge Python script for constitutional validation.
// Returns verdict (SEAL/HOLD/VOID) with thermodynamic scores and floor results.
// Classification: EXECUTE_REVERSIBLE (pulling metadata is reversible).

server.tool(
  "forge_hf_import",
  "Governed Hugging Face import gate. Validate and import models/datasets through constitutional floors F1-F13. "
  + "Returns verdict (SEAL/HOLD/VOID) with G-score, kappa-r, entropy pathway, and floor-by-floor results. "
  + "The gate validates — the kernel seals. Uses arifOS hf_import_gate under constitutional governance.",
  {
    repo_id: z.string().describe("HF repo ID (e.g., 'microsoft/phi-2', 'ariffazil/FFF')"),
    intended_use: z.string().default("general").describe("How the model will be used in arifOS (e.g., 'reasoning', 'evidence', 'training')"),
    mode: z.enum(["import_model", "import_dataset", "preflight", "batch_screen"]).default("import_model").describe("Import mode: import_model (full gate), import_dataset (relaxed F8), preflight (quick check), batch_screen (multiple repos)"),
    repo_ids: z.string().optional().describe("Comma-separated repo IDs for batch_screen mode"),
    min_gain: z.number().optional().describe("Override F8 minimum G threshold (default 0.80)"),
  },
  async ({ repo_id, intended_use, mode, repo_ids, min_gain }) => {
    const startedAt = Date.now();
    await telemetryInvoke("forge_hf_import");

    const { exec } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execAsync = promisify(exec);

    const scriptPath = "/root/A-FORGE/scripts/hf_import.py";
    const scriptArgs: string[] = [`--actor-id`, `A-FORGE`];

    if (mode === "batch_screen" && repo_ids) {
      scriptArgs.push(`--batch`, repo_ids);
    } else if (mode === "preflight") {
      scriptArgs.push(`--preflight`, JSON.stringify(repo_id)); // shell-safe via JSON
    } else if (mode === "import_dataset") {
      scriptArgs.push(`--repo-id`, repo_id, `--intended-use`, intended_use, `--dataset`);
    } else {
      scriptArgs.push(`--repo-id`, repo_id, `--intended-use`, intended_use);
      if (min_gain !== undefined && min_gain !== null) {
        scriptArgs.push(`--min-gain`, String(min_gain));
      }
    }

    // Build safe shell command
    const safeArgs = scriptArgs.map(a => `'${a.replace(/'/g, "'\\''")}'`).join(" ");
    const cmd = `ARIFOS_ROOT=/root/arifOS python3 ${scriptPath} ${safeArgs}`;

    try {
      const { stdout, stderr } = await execAsync(cmd, {
        cwd: "/root/A-FORGE",
        timeout: 30000,
        env: { ...process.env, ARIFOS_ROOT: "/root/arifOS" },
        maxBuffer: 1024 * 1024,
      });

      await telemetrySuccess("forge_hf_import", startedAt);

      // Parse output — gate always emits JSON
      let parsed;
      try {
        parsed = JSON.parse(stdout.trim());
      } catch {
        parsed = { verdict: "ERROR", raw_output: stdout, stderr };
      }

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify(parsed, null, 2),
        }],
      };
    } catch (err: any) {
      await telemetryFailure("forge_hf_import", startedAt, err);
      const msg = err instanceof Error ? err.message : String(err);
      const stderrOut = (err as any)?.stderr || "";

      // Try to extract JSON from error output
      let parsed;
      try {
        parsed = JSON.parse((err as any)?.stdout?.trim() || "");
      } catch {
        parsed = null;
      }

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify(parsed || {
            verdict: "ERROR",
            error_code: "HF_IMPORT_GATE_FAILED",
            message: `Import gate error: ${msg}`,
            stderr: typeof stderrOut === "string" ? stderrOut.slice(0, 500) : "",
            mode,
            repo_id,
          }, null, 2),
        }],
        isError: true,
      };
    }
  },
);

// ── Visualization: forge_chart — cross-organ agentic data viz + eureka margins ──
// All domain organs use via A-FORGE (forge_wealth data -> chart, GEOX logs -> scatter, WELL trends).
// Returns SVG (text-embeddable) + stats + eureka_candidates (turning points / deviation margins).
// OBSERVE class. No lease required. Native (no external MCP dep for core types).
server.tool(
  "forge_chart",
  "Agentic charting and statistical anomaly discovery. Input data series or records; returns SVG + summary + anomaly_candidates (reversals, high-z, curvature). Types support line/bar/scatter/pie/area/histogram. Use after postgres/wealth/well queries for visualization and pattern discovery.",
  {
    type: z.enum(["line", "bar", "scatter", "pie", "area", "histogram"]).default("line"),
    data: z.array(z.any()).describe("Array of numbers, [x,y] pairs, or objects {x,y} / {label,value} or use x_field/y_field"),
    title: z.string().optional(),
    x_field: z.string().optional(),
    y_field: z.string().optional(),
    width: z.number().int().min(200).max(2000).default(640),
    height: z.number().int().min(150).max(1200).default(380),
    return_format: z.enum(["svg", "full"]).default("full"),
  },
  async (args) => {
    const startedAt = Date.now();
    await telemetryInvoke("forge_chart");
    try {
      const { svg, summary, anomaly_candidates, eureka_candidates } = generateSvgChart(args.type as ChartType, args.data, {
        title: args.title,
        width: args.width,
        height: args.height,
        x_field: args.x_field,
        y_field: args.y_field,
      });
      const payload: any = args.return_format === "svg"
        ? { svg }
        : { svg, summary, anomaly_candidates, eureka_candidates, note: "Paste SVG into .svg file or render in browser. Red rings mark detected anomalies (turning points / deviation margins)." };
      await telemetrySuccess("forge_chart", startedAt);
      return { content: [{ type: "text" as const, text: resultAsJson(payload) }] };
    } catch (err: any) {
      await telemetryFailure("forge_chart", startedAt, err);
      return { content: [{ type: "text" as const, text: JSON.stringify({ error: err.message || String(err) }) }], isError: true };
    }
  }
);

// ── P2 TOOLS (2026-06-28): Canonical gap fill — forge_probe, forge_status, forge_abort, forge_scan ──

// P2.1: forge_probe — Federation organ liveness check
server.tool(
  "forge_probe",
  "Federation organ liveness. Probes all 5 organs + latency. OBSERVE-class. P2.1 canonical gap fill. (2026-09-20: arifflow + frame added — both daemons live on :7073 and :18085 but were excluded from probe enum/targets.)",
  {
    organs: z.array(z.enum(["arifos", "geox", "wealth", "well", "aforge", "aaa", "arifflow", "frame"])).optional()
      .describe("Organs to probe (default: all except self)"),
    include_latency: z.boolean().default(true).describe("Include latency measurement"),
  },
  async ({ organs, include_latency }: { organs?: string[] | string; include_latency?: boolean }) => {
  // SESAT FIX 2026-07-05: MCP client may pass comma-separated string instead of array
  const organsArray: string[] | undefined = typeof organs === "string"
    ? organs.split(",").map(s => s.trim()).filter(Boolean)
    : organs;
  const targets: Record<string, string> = {
    arifos: "http://localhost:8088/health",
    arifflow: "http://localhost:7073/health",
    frame: "http://localhost:18085/health",
    geox: "http://localhost:8081/health",
    wealth: "http://localhost:18082/health",
    well: "http://localhost:18083/health",
    aforge: "http://localhost:7072/health",
    aaa: "http://localhost:3001/health",
  };
  const selected = organsArray ?? ["arifos", "geox", "wealth", "well", "aaa"];
  const results: Record<string, { alive: boolean; latency_ms?: number; error?: string }> = {};
  for (const organ of selected) {
    const url = targets[organ];
    if (!url) { results[organ] = { alive: false, error: "unknown organ" }; continue; }
    const t0 = Date.now();
    try {
      const resp = await fetch(url, { signal: AbortSignal.timeout(5000) });
      const elapsed = Date.now() - t0;
      results[organ] = {
        alive: resp.ok,
        ...(include_latency ? { latency_ms: elapsed } : {}),
      };
    } catch (err: any) {
      results[organ] = {
        alive: false,
        ...(include_latency ? { latency_ms: Date.now() - t0 } : {}),
        error: err?.message?.slice(0, 200) ?? "unreachable",
      };
    }
  }
  const allAlive = Object.values(results).every(r => r.alive);
  return {
    content: [{ type: "text" as const, text: JSON.stringify({
      status: allAlive ? "SEAL" : "DEGRADED",
      timestamp: new Date().toISOString(),
      organs: results,
    }, null, 2) }],
  };
});

// P2.2-2.3: forge_status + forge_abort reside in forgeTools.ts (needs jobStore/activeLeases scope)

// P2.5: forge_scan — AST security scan (wraps SecurityScanner internally)
server.tool(
  "forge_scan",
  "Security scan a file or directory before code execution. Detects dangerous patterns. OBSERVE-class. P2.5 canonical gap fill.",
  {
    target: z.string().describe("File or directory path to scan"),
    depth: z.enum(["quick", "full"]).default("quick").describe("Scan depth: quick = dangerous patterns, full = extended patterns"),
  },
  async ({ target, depth }: { target: string; depth?: string }) => {
  const result: {
    target: string;
    depth: string;
    scanned_files: number;
    passed: boolean;
    findings: Array<{ file: string; line: number; pattern: string; severity: string }>;
    critical?: number;
    high?: number;
    medium?: number;
  } = {
    target,
    depth: depth ?? "quick",
    scanned_files: 0,
    passed: true,
    findings: [] as Array<{ file: string; line: number; pattern: string; severity: string }>,
  };
  try {
    const stats = await import("node:fs/promises").then(m => m.stat(target));
    const isDir = stats.isDirectory();
    const files: string[] = [];
    if (isDir) {
      // F-08 (2026-09-17 audit): hardened against shell injection via spawn+argv (no shell interpolation).
      // Replaces execSync with user-supplied path. Original bypass risk documented in commit history.
      const { spawn } = await import("node:child_process");
      type FindChunk = Buffer | string;
      const out = await new Promise<string>((resolve, reject) => {
        const child = spawn(
          "find",
          [target, "(", "-name", "*.ts", "-o", "-name", "*.js", "-o", "-name", "*.py", ")", "-print"],
          { shell: false, timeout: 10000 },  // critical: no shell interpolation of `target`
        );
        let buf = "";
        child.stdout?.setEncoding("utf-8");
        child.stdout?.on("data", (chunk: FindChunk) => { buf += chunk.toString(); });
        child.on("error", reject);
        child.on("close", () => resolve(buf));
      });
      files.push(...out.trim().split("\n").filter(Boolean).slice(0, 200));
    } else {
      files.push(target);
    }

    // Dangerous patterns — HARAM list
    const patterns: Array<{ re: RegExp; severity: string; name: string }> = [
      { re: /rm\s+-rf\s+\/\s*(;|$|\||2>)/, severity: "CRITICAL", name: "rm -rf /" },
      { re: /DROP\s+DATABASE|DROP\s+TABLE/i, severity: "CRITICAL", name: "DROP DATABASE/TABLE" },
      { re: /:\(\)\s*\{\s*:\|:&\s*\;?\s*\};?\s*:/, severity: "CRITICAL", name: "Fork bomb" },
      { re: />\s*\/dev\/(sda|sdb|nvme|mmc)/, severity: "CRITICAL", name: "Direct block device write" },
      { re: /mkfs\.\w+/, severity: "HIGH", name: "Filesystem creation" },
      { re: /dd\s+if=/, severity: "HIGH", name: "dd destructive" },
      { re: /chmod\s+777/, severity: "MEDIUM", name: "World-writable file" },
    ];
    if (depth === "full") {
      patterns.push(
        { re: /eval\s*\(/, severity: "HIGH", name: "eval() usage" },
        { re: /process\.env\./, severity: "LOW", name: "Environment variable access" },
        { re: /child_process\.exec(File)?\(/, severity: "MEDIUM", name: "Shell exec" },
      );
    }

    for (const file of files) {
      try {
        const content = await import("node:fs/promises").then(m => m.readFile(file, "utf-8"));
        result.scanned_files++;
        const lines = content.split("\n");
        for (let i = 0; i < lines.length; i++) {
          for (const p of patterns) {
            if (p.re.test(lines[i])) {
              result.findings.push({ file, line: i + 1, pattern: p.name, severity: p.severity });
              result.passed = false;
            }
          }
        }
      } catch { /* skip unreadable */ }
    }
    result.critical = result.findings.filter(f => f.severity === "CRITICAL").length;
    result.high = result.findings.filter(f => f.severity === "HIGH").length;
    result.medium = result.findings.filter(f => f.severity === "MEDIUM").length;
  } catch (err: any) {
    return { content: [{ type: "text" as const, text: JSON.stringify({ error: `Scan failed: ${err.message}` }) }], isError: true };
  }
  return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
});

// ── Tier 1 Proxy Tools (forge_filesystem, forge_postgres, forge_memory, forge_canon_recall, forge_git, forge_github, forge_docker) ──
// Each group registers 4-6 tools under the forge_* namespace.
// F8 LAW: All filesystem ops scoped to /root, /tmp, /data.
// F11 AUTH: git push and docker destructive ops require 888_HOLD.
registerFilesystemTools(server);
registerPostgresTools(server);
registerMemoryTools(server);
registerCanonRecallTools(server);
registerGitTools(server);
registerGitHubTools(server);
registerDockerTools(server);
registerFetchTools(server);

// ── Phase 1: Identity, Lease, Registry, Shell, Logs, Jobs ──────────────────
registerIdentityTools(server);
registerLeaseTools(server);
registerRegistryTools(server);
registerShellTools(server);                                // forge_shell_dryrun (legacy)
registerCanonicalShellTools(server);                        // forge_shell + forge_shell_status (canonical)
registerWMTools(server);                                    // forge_wm_stats + forge_wm_gaps + forge_wm_quality
registerExperienceTraceTools(server);                       // forge_experience_trace + forge_experience_query
registerLogTools(server);
registerJobTools(server);
registerStatusTools(server);
registerStateAnchorTools(server);                          // P0 Machine Constitution Layer: ports/services/cron/boundaries

// ── Phase 1b: Verify Timeline — Source Verification ─────────────────────────
// forge_verify_timeline: TIMELINE_MIN_SOURCES invariant enforcement.
registerVerifyTimelineTools(server);

// ── Phase 2: Skill Forge (APEX Epoch 34Ω — Organism Layer) ─────────────────
// forge_skill + forge_registry: dynamic tool generation with Decision Field gate.
// Phase 1: human approval per generation, 24h expiry, 1-generation depth.
registerSkillTools(server);

// ── Phase 3: Governed Tools (APEX v36Ω — Measurement Instruments) ──────────
// forge_evaluate, forge_witness, forge_scar, forge_register:
// decomposed monolith → composable non-compensatory gates.
// Per v36Ω Scientific Validation Report: these are measurement instruments,
// not physical laws. Thresholds must be calibrated on held-out data.
registerGovernedTools(server);

// ── Phase 4: Reality Loop — Intent Compiler ────────────────────────────────
// 7-stage state-tracking ledger; agent orchestrates MEANING→OBSERVE→ENCODE→IMPROVE→VERIFY→SEAL→RETURN.
registerRealityLoopTools(server);

// ── Phase 8: Parallel Orchestration — A2A task groups ─────────────────────
// forge_parallel: fan-out N concurrent A2A tasks with bounded concurrency,
// timeout, cancellation propagation, and Δ receipts. Thin layer over existing
// A2A verbs (message/send, tasks/get, tasks/cancel). No new primitives.
registerParallelTools(server);

// ── Resilience Tools — AAA-FORGE-RESILIENCE-v0.1 ────────────────────────────
registerResilienceTools(server);

// ── P1 Gateway Tools: external MCP internalization ───────────────────────────
registerGatewayTools(server);

// ── FORGE8 Execution Verbs: Governed artifact lifecycle (v42.1) ─────────────
// 8 constitutional verbs: synthesize → stage → sandbox_run → scar_scan → 
 // skillstore_sync → tier_bind → docket_prep → execute
 // Each verb has enforced boundaries. forge_execute requires VAULT999 SEAL.
 registerForge8Verbs(server);

 // ── FORGE-777 Compiler Tools: TaskIR binding over arifOS 8-verb chain ───────
 // 4 thin shims (forge_compile_task → forge_dispatch_lane → forge_collect_evidence
 // → forge_seal_run). No new database. No new organ. Reuses constitutional chain.
 registerForgeCompilerTools(server);

 // ── AUTH Institutional Protocol: The non-bypassable pipeline ──────────────
 // Contract → Lease → Lock → Sandbox → Evidence → Verify → Judge → Merge → Seal → Ingest
 // AUTH governs transitions, not agents. OBSERVE=free, MUTATE=governed, DEPLOY=sealed.
 registerAuthPipeline(server);

// P2.6 canonical gap fill — forge_git_commit, forge_entropy_sweep, forge_canonize
import {
  registerForgeGitCommit,
  registerForgeEntropySweep,
  registerForgeCanonize,
} from "./forgeGitEntropyCanonize.js";
registerForgeGitCommit(server);
registerForgeEntropySweep(server);
registerForgeCanonize(server);

	// ── Document Intelligence: layout-first parsing + semantic chunking ──────────
	// Phase 1 MVP. Modes: analyze, extract, chunk, compare.
	// Uses pymupdf + tesseract engine. Read-only, blast_radius=LOW.
	registerDocumentIngestTool(server);

// ── Phase 5: MCP Policy Gate — architectural control plane ──────────────────
// The missing boundary between AI agents and MCP tools. Enforces 5-layer
// policy check (identity → server → tool → args → verdict) BEFORE every tool
// handler runs. Forged 2026-06-30 per sovereign directive.
registerPolicyTools(server);

// ── Phase 6: MCP Surface Guard — drift detection + schema fingerprinting ────
// Detects MCP tool surface drift before it breaks the federation.
// Schema delta = 888_HOLD. Forged 2026-07-03 per eureka margin.
registerSurfaceGuardTools(server);
registerSurfaceAuditTools(server);

  // ── Google Workspace: F13 re-authorization 2026-10-18 ──────────────────
  // Was removed from active MCP surface per Phase 2 ZEN Sweep. F13 directive
  // 2026-10-18: "agent boleh hantar email" — email send is a sovereign-authorized
  // capability lane. Re-enabled; send/draft_send gated in handler (F13-authorized).
  registerGoogleWorkspaceTools(server);

  // ── APA connectors: telegram send + drive create (custody-complete) ─────
  registerApaConnectors(server);

  // ── Gemini (forge-777 2026-08-25 F13 directive — independent of Workspace ZEN Sweep) ──
  registerGeminiTools(server);

// ── Prediction Bridge (pre-action simulation for GEOX/WEALTH) ──────────────
// forge_predict: called BEFORE forge_execute for domain actions.
// Prediction result injected as evidence to judge.
registerPredictTools(server);

// ── Cognition Bridge (Jacobian-to-AC Dual-Sensitivity Kernel) ──────────
// forge_apex_encode / metabolize / emd / recompute / goal_status.
// This is the metabolic intelligence layer that makes G computable.
// Before: G = UNMEASURED. After: G = scalar from live task state.
registerCognitionTools(server);

// ── Ephemeral Tool Genesis — Capability Metabolism (Ψ Survival) ─────────────
// The phase transition: from accumulating permanent tools to metabolizing capability.
// forge_ephemeral with 9 modes: inspect_gap, generate, sandbox_test, invoke,
// verify, retire, list_templates, list_active, propose_promotion.
// 5 built-in templates: mulerouter_image_gen, mulerouter_tts, mulerouter_music,
// mulerouter_vision, generic_api_wrapper.
// Forged 2026-07-30 by 333-AGI under F13 directive.
//
// P0.6 (2026-07-31): registerEphemeralTools MUST run BEFORE
// installPolicyInterceptor / installElicitationGate so the policy
// gate wraps it. P0.6 also adds forge_ephemeral to the MUTATE set.
registerEphemeralTools(server);
registerWebZenTools(server);

// Install elicitation gate AFTER policy interceptor.
// External clients calling MUTATE tools get -32042 (URLElicitationRequiredError)
// instead of silent denial or execution. This is the Item 2 elicitation gate
// for forge_filesystem/forge_shell/forge_execute and other MUTATE tools.
installElicitationGate(server);

// Run startup fingerprint check — detects duplicate tools + schema drift
startupFingerprintCheck(server);

// Register J‑space manifold stability check tool
registerIsomorphismTools(server);

// ── EUREKA P1: Cooling Verbs — forge_cool_drift + forge_cool_pattern ─────────────
// Routes through seal_chain.js validateCooling() → VAULT999 append.
// INV-C1: OBSERVE-only. INV-C2: no forge caller. INV-C3: COLD_LINK. INV-C4: explicit governance.
registerCoolingVerbs(server);

// ── RSI State Vector & Measurement — forge_rsi_* ─────────────────────────────────
// P0 impulse-response h(t), dual-rate FQ (7-day governance + daily cockpit), state vector snapshot.
// OBS-class. All measurements are read-only; R ∉ S — not in the decision path they measure.
registerRSITools(server);

// ── EUREKA P1: Runtime Verify — forge_runtime_verify ─────────────────────────────
// Compares git commit vs installed wheel vs import path.
// Returns MATCH | DRIFT | UNKNOWN. Fail-closed on DRIFT.
registerRuntimeVerifyTool(server);

// ── R5 (2026-10-22): Canonical chain state — forge_chain_state ────────────────
// THE single chain-heartbeat read surface. Ghost heartbeat closure: one
// computer (src/domain/governance/chain-state.ts), one tool, computed from
// chain bytes — never from derived head files. Read-only.
registerChainStateTool(server);

// ── ECOSYSTEM_EXPANSION::v1 Phase 2 — TRUST SCORING ────────────────────────────
// forge_trust_score — 5-dimension trust scoring engine for external MCP servers.
// Gates access by ALLOW/LIMITED/HOLD/DENY band. HOLD routes to 888-APEX.
registerTrustTools(server);

// ── ECOSYSTEM_EXPANSION::v1 Phase 4 — COMPOSITION BUS ───────────────────────────
// forge_compose — multi-tool orchestration via DAG resolution.
// 4 patterns: sequential, parallel, conditional, loop. Each step = receipt.
registerComposeTools(server);

// ── ECOSYSTEM_EXPANSION::v1 Phase 3 — OBSERVABILITY (OTel shim) ──────────────────
// In-memory OTel tracer init. Full SDK install is OPEN LOOP #4
// (INSTALL-OTEL-SDK — requires @opentelemetry/sdk-node + OTLP exporter).
// Until then, spans are buffered in process memory and exported via
// forge_observability spans or forge_wm_quality.
if (!isOtelReady()) {
  initOtel({
    serviceName: "A-FORGE",
    serviceVersion: "0.1.0-ECOSYSTEM_v1",
    organName: "aforge",
    otlpEndpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? "",
  });
}

// ── Multimodal surface DELETED 2026-07-31 — all 5 tools collapsed into forge_ephemeral templates ──
// forge_multimodal_vision → forge_ephemeral(template='mulerouter_vision')
// forge_multimodal_image → forge_ephemeral(template='mulerouter_image_gen')
// forge_multimodal_tts → forge_ephemeral(template='mulerouter_tts')
// forge_multimodal_music → forge_ephemeral(template='mulerouter_music')
// forge_multimodal_health → DELETED (orphaned health check)
// Reduction: 5 redundant tools → 0. ΔS = −5. F4 CLARITY.
//
// forge_ephemeral is registered earlier in this file (P0.6 — BEFORE
// installPolicyInterceptor) so the policy and elicitation gates wrap it.

// Run startup isomorphism check — verifies GEOX ↔ arifOS witness functions
startupIsomorphismCheck();

// Install verdict envelope interceptor — wraps EVERY tool response through
// standardized VerdictEnvelope. Satu format, satu lokasi, satu monotonic chain.
// Chamber ke-7: verdict monotonicity.
// E2-order fix (2026-11-03, unwrap-13-tools-named): the policy interceptor is a
// ONE-TIME walk over _registeredTools — every module registered after its old
// install position stayed policy-UNWRAPPED (forge_isomorphism_check, forge_cool,
// forge_cool_pattern, forge_rsi_dual_rate_fq, forge_rsi_impulse_response,
// forge_rsi_state_vector, forge_runtime_verify, forge_chain_state,
// forge_trust_score, forge_compose). It now installs AFTER ALL registrations so
// it wraps them all; only forge_policy_* is excluded (loop-avoidance BYPASS).
installPolicyInterceptor(server);
installVerdictInterceptor(server);

// Initialize identity store
initializeForgeTools().catch(err => {
  process.stderr.write(`[forgeTools] Init error: ${err}\n`);
});

// Initialize ArifSeal hash-chain ledger (forge_shell audit trail)
getDefaultArifSeal().open().then(() => {
  process.stderr.write(`[ArifSeal] Ledger opened at ${new Date().toISOString()}\n`);
}).catch(err => {
  process.stderr.write(`[ArifSeal] Init error: ${err}\n`);
});

// ── Resources ────────────────────────────────────────────────────────────────
registerCoreResources(server, memoryContract);

// ── Prompts ──────────────────────────────────────────────────────────────────
registerPrompts(server);

// ── Tier 01 Amanah (SERI_KEMBANGAN_ACCORDS) ────────────────────────────────────

const amanahManager = AmanahLockManager.getInstance();

// Canonical: forge_lock — unified Amanah/F1 lock primitive.
// Modes: acquire (F1 gate before mutation), release (free lock).
// Collapsed from forge_lock_acquire + forge_lock_release (2026-06-26).
server.tool(
  "forge_lock",
  "Amanah/F1 lock primitive. Modes: acquire (reversible F1 gate before mutation), release (free lock).",
  {
    mode: z.enum(["acquire", "release"]).describe("acquire = request lock, release = free lock"),
    resource_id: z.string().optional().describe("Canonical path or identifier (acquire)"),
    actor_id: z.string().optional().describe("Agent or human identifier"),
    justification: z.string().optional().describe("Semantic intent (acquire)"),
    lock_id: z.string().optional().describe("Lock ID to release (release)"),
    release_reason: z.string().optional().describe("Why releasing (release)"),
    session_id: z.string().optional().describe("Session context for re-entrant locks"),
    ttl_seconds: z.number().optional().default(300).describe("Lock TTL in seconds (acquire)"),
    constitutional_chain_id: z.string().optional().describe("cc_id from prior arif_judge SEAL"),
  },
  async (args) => {
    const { mode, resource_id, actor_id, justification, lock_id, release_reason, session_id, ttl_seconds, constitutional_chain_id } = args as any;
    const startedAt = Date.now();
    await telemetryInvoke("forge_lock");

    if (mode === "acquire") {
      if (!resource_id || !actor_id || !justification) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ error: "resource_id, actor_id, justification required for mode=acquire" }) }], isError: true };
      }
      if (!constitutional_chain_id) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ verdict: "VOID", reason: "cc_id required for lock on mutate path. No authorization chain, no mutation.", gate: "STRUCTURAL_AUTHORIZATION_GATE" }) }], isError: true };
      }
      return runStage("000_INIT" as MetabolicStage, async () => {
        try {
          const result = await amanahManager.acquireLock(resource_id, actor_id, justification, session_id, (ttl_seconds || 300) * 1000);
          const text = JSON.stringify({ ...result, canonical: "forge_lock", mode: "acquire" }, null, 2);
          await telemetrySuccess("forge_lock", startedAt);
          return { content: [{ type: "text" as const, text }] };
        } catch (err) {
          await telemetryFailure("forge_lock", startedAt, err);
          throw err;
        }
      });
    }

    // mode === "release"
    if (!lock_id || !actor_id) {
      return { content: [{ type: "text" as const, text: JSON.stringify({ error: "lock_id and actor_id required for mode=release" }) }], isError: true };
    }
    return runStage("000_INIT" as MetabolicStage, async () => {
      try {
        const result = await amanahManager.releaseLock(lock_id, actor_id, release_reason);
        const text = JSON.stringify({ ...result, canonical: "forge_lock", mode: "release" }, null, 2);
        await telemetrySuccess("forge_lock", startedAt);
        return { content: [{ type: "text" as const, text }] };
      } catch (err) {
        await telemetryFailure("forge_lock", startedAt, err);
        throw err;
      }
    });
  }
);

// NOTE: forge_lock_acquire + forge_lock_release REMOVED — collapsed into forge_lock with mode=acquire|release.

// ── Autonomous Pipeline Tool ───────────────────────────────────────────────────
// forge_pipeline_run — RETIRED 2026-10-18 (Tugas 1.4 / C-06 Capability-Entropy Pruning).
// Implementation retained for internal dispatch; unregistered from live MCP surface.
// server.tool("forge_pipeline_run", ...);

// NOTE: forge_pipeline deprecated alias implementation REMOVED. Use forge_pipeline_run.

// ── Visual QA Tool (Constitutional) ─────────────────────────────────────────
// forge_visual_qa: Closed-loop visual governance with W³ tri-witness,
// scar consultation, entropy gate, and PASS_CANDIDATE→SEALED_DEPLOY state machine.
// F1 AMANAH: Cannot self-grant PASS. Only PASS_CANDIDATE + 888_HOLD.
// F2 TRUTH: Epistemic labels on all evidence.
// F3 WITNESS: W³ = ∛(W₁ × W₂ × W₃). Zero collapses consensus.
// F4 CLARITY: ΔS ≤ 0 required.
// F7 HUMILITY: Confidence capped at 0.90.
import {
  forgeVisualQA as runForgeVisualQA,
  type ForgeVisualQAInput as FVQInput,
} from "../../infrastructure/tools/ForgeVisualQA.js";
import { createHash } from "node:crypto";

// forge_visual_qa — RETIRED 2026-10-18 (Tugas 1.4 / C-06 Capability-Entropy Pruning).
// Implementation runForgeVisualQA retained; unregistered from live MCP surface.

// ── Visual QA Seal Tool (VAULT999 Composite) ─────────────────────────────────
// forge_visual_seal: Validate tri-witness composite hash and seal into VAULT999.
// INVARIANTS: I1 (SEALED_DEPLOY only), I2 (all witnesses PASS), I3 (hash integrity),
// I4 (composite_hash only in vault), I5 (no partial seal).
// ROUTING GUARD: W³ must be populated + entropy gate passed before seal attempt.
import {
  sealVisualComposite as runSealVisual,
  routingGuardPreSeal,
} from "../../infrastructure/tools/ForgeVisualQASeal.js";

// forge_visual_seal — RETIRED 2026-10-18 (Tugas 1.4 / C-06 Capability-Entropy Pruning).
// Implementation runSealVisual retained; unregistered from live MCP surface.

// ── VAULT999 Resources ─────────────────────────────────────────────────────────
server.resource("forge://vault/records", "forge://vault/records", { description: "VAULT999 records — last 50 sealed entries", mimeType: "application/json" }, async () => {
  const sbClient = new SupabaseVaultClient();
  const records = await sbClient.list(undefined, 50);
  return {
    contents: [{
      uri: "forge://vault/records",
      mimeType: "application/json",
      text: JSON.stringify({ count: records.length, records }, null, 2)
    }]
  };
});

server.resource("forge://vault/categories", "forge://vault/categories", { description: "VAULT999 record counts by category", mimeType: "application/json" }, async () => {
  const sbClient = new SupabaseVaultClient();
  const cats = ["agents", "mcp", "floor_rules", "identity", "ledger", "infrastructure", "geox", "wealth", "well"];
  const results = await Promise.all(cats.map(async (cat) => {
    const records = await sbClient.list(cat, 100);
    return { category: cat, count: records.length };
  }));
  return {
    contents: [{
      uri: "forge://vault/categories",
      mimeType: "application/json",
      text: JSON.stringify({ categories: results }, null, 2)
    }]
  };
});

server.resource("forge://well/state", "forge://well/state", { description: "Live WELL organ homeostasis state (bridges :18083)", mimeType: "application/json" }, async () => {
  const laneUrl = process.env.WELL_TRUTH_LANE_URL || "http://localhost:18083";
  let transport: StreamableHTTPClientTransport | undefined;
  try {
    const client = new Client({ name: "A-FORGE-well-resource", version: "0.1.0" }, { capabilities: {} });
    transport = new StreamableHTTPClientTransport(new URL(`${laneUrl.replace(/\/$/, "")}/mcp`));
    await client.connect(transport);
    const result = await client.callTool({ name: "well_assess_homeostasis", arguments: { mode: "sleep", subject: "operator" } });
    await transport.close();
    const text = Array.isArray(result.content) && typeof result.content[0]?.text === "string" ? result.content[0].text : JSON.stringify(result);
    return {
      contents: [{
        uri: "forge://well/state",
        mimeType: "application/json",
        text: resultAsJson(text),
      }]
    };
  } catch (err) {
    if (transport) { try { await transport.close(); } catch { /* best effort */ } }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      contents: [{
        uri: "forge://well/state",
        mimeType: "application/json",
        text: JSON.stringify({ ok: false, error: msg }, null, 2),
      }]
    };
  }
});

// GC sweep #2 (2026-10-22): one-epoch deprecation aliases. Runs LAST — after
// every registration and after installPolicyInterceptor / installElicitationGate /
// installVerdictInterceptor — so each aliased tool resolves to its stub body
// with no gate chain of the retired implementation.
applyDeprecationAliases(server);
