<!-- CURRENT-VERIFIED-STATE :: 2026-10-11 hand-audit evidence lives in the GENERATED block below + docs/state/forge-state.json · pre-doctrine text: docs/archive/README-2026-10-16-pre-doctrine.md -->

<!-- SOT-MANIFEST
federation_release: v2026.12.6
last_verified: 2026-12-31T02:03:00Z (public /health; the generated block below carries its own date)
live_commit: e90d117 (deployed_commit on https://forge.arif-fazil.com/health, 2026-12-31; a dated observation, ask /health for now)
sense_port: 7071 (healthy)
forge_port: 7072 (healthy)
tools_live: 99 (tool_count on the public /health · re-probed 2026-12-31) · 88 stateless (last measured 2026-12-13)
authority_ceiling: 777_FORGE (execution only — never adjudicate)
apex_zen: A2A delegates ⊥ MCP equips ⊥ ACT mutates ⊥ arifOS governs ⊥ F13 decides
act_ingress: HMAC-SHA256 PATH PRESENT · end-to-end identity binding NOT proven (sessionGate verdict-string inference is an open defect — see generated block)
infra_organs: arifFlow:7073 METABOLISM, FED:7074 ADVISORY, FRAME:frame-organ OBSERVE (FLAME:18901 decommissioned 2026-09-04)
truth_rule: MCP tools/list on :7072 beats any static count in prose
public_a2a_card: none by default — A-FORGE is actuator, not a public A2A mind
-->

<a id="current-verified-state"></a>
<!-- GENERATED:CURRENT-STATE:BEGIN · source: scripts/generate_forge_state.py · never hand-edit -->
> ### ⚠️ Current verified state — generated, never hand-edited
>
> **Runtime self-measurement** (`http://127.0.0.1:7072/health @2026-12-13T07:03:09Z`): **healthy** · commit `0758dac` · tools listed **99** (88 stateless) · authority ceiling `777_FORGE` · transport streamable-http.
>
> **Independent/hand audit** (2026-10-11, live re-probe by FI-008 (forge_registry_status + observed MUTATE-class call)): a MUTATE-class call without presented authority was stopped by A_THINK_GUARD (BUDGET: max_tools=0). Enforcement is **action class + budget — NOT a SEAL verdict binding**. Open defects: invocation-telemetry writer has no governance-outcome field: a kernel HOLD (can_claim_success:false) persisted as ok:true · refusal cause (A_THINK_GUARD) appears 0x in the ledger · sessionGate.ts:315 infers verified from verdict == SEAL (a verdict string is not identity evidence) · default session ids are manufactured with a SEAL- prefix when none is supplied.
>
> **Self-measurement ≠ independent audit.** A tested unauthorised MUTATE-class request was
> refused; universal SEAL-verdict binding is the **target architecture, not the measured
> enforcement mechanism**. If this block conflicts with the live gateway, the gateway wins —
> re-run `python scripts/generate_forge_state.py`.
>
> Machine state: [`docs/state/forge-state.json`](./docs/state/forge-state.json) ·
> Badge feed: [`docs/state/badges/`](./docs/state/badges/)
<!-- GENERATED:CURRENT-STATE:END -->

<p align="center">
  <img src="docs/assets/a-forge-hero.png" alt="A-FORGE — authorized intent through boundary gates to forge execution, observed consequence and receipt, with the brake: no authority, no mutation" width="100%">
</p>

# A-FORGE

### Execution without self-authorization.

A-FORGE is the **execution plane** of the arifOS federation. It exposes bounded operational capabilities for code, infrastructure, security, web interaction and orchestration — and it does not judge, authorize or certify its own work.

> **A tested unauthorised MUTATE-class request was refused.**
> Universal SEAL-verdict-bound execution is the **target architecture, not yet the measured enforcement mechanism.**

**The hands never judge. Capability is not permission.**

[Quick Start](#30-second-proof-read-only) · [Current Verified State](#current-verified-state) · [Enforcement Model](#current-enforcement-model-measured) · [Known Defects](#known-defects) · [Tool Discovery](#tool-discovery) · [Security](#security-and-threat-boundary)

## In 30 seconds

| | |
|---|---|
| **The problem** | A tool that can act is not thereby allowed to act. |
| **What A-FORGE does** | It is the hands of the federation: it runs code, infrastructure, security, web and orchestration jobs, only inside limits that someone else set. |
| **Who decides** | arifOS judges. The human holds the final veto. A-FORGE never grants itself permission. |
| **Try it** | Start the gateway, then `curl -sf http://localhost:7072/health`. Read-only; it changes nothing. |
| **What is not proven yet** | That every execution is bound to a real `SEAL` verdict and a verified identity. See [Known defects](#known-defects) and [The loop with arifOS](#the-loop-with-arifos). |

## Why A-FORGE exists

An AI agent that can write code, restart a service or open a browser is powerful. Being able to do something does not give the right to do it. So the federation splits the work: one organ judges ([arifOS](https://github.com/ariffazil/arifOS#readme)), another carries out what was authorized (A-FORGE). The executor has no vote on whether it may execute.

## Who maintains this

**Muhammad Arif bin Fazil (ARIF)** is the human author, architect and maintainer. AI agents contributed as transcribers and builders under his instruction; they are not credited as creators. The final human veto (F13) sits above every component in the federation, A-FORGE included.


**Ships** [![npm](https://img.shields.io/npm/v/@ariffazil/a-forge?style=flat-square)](https://www.npmjs.com/package/@ariffazil/a-forge) [![npm downloads](https://img.shields.io/npm/dm/@ariffazil/a-forge?style=flat-square)](https://www.npmjs.com/package/@ariffazil/a-forge) [![License: AGPL-3.0](https://img.shields.io/github/license/ariffazil/A-FORGE?style=flat-square)](./LICENSE) [![Awesome AI Governance](https://img.shields.io/badge/Awesome-AI_Agent_Governance-orange?style=flat-square)](https://github.com/agentrust-io/awesome-ai-governance#governance-frameworks)

**Checked by machines** [![Agentic CI](https://img.shields.io/github/actions/workflow/status/ariffazil/A-FORGE/agentic-ci.yml?branch=main&label=Agentic%20CI&style=flat-square)](https://github.com/ariffazil/A-FORGE/actions/workflows/agentic-ci.yml) [![Boundary guard](https://img.shields.io/github/actions/workflow/status/ariffazil/A-FORGE/a-forge-boundary-guard.yml?branch=main&label=Boundary%20guard&style=flat-square)](https://github.com/ariffazil/A-FORGE/actions/workflows/a-forge-boundary-guard.yml) [![governance gate](https://img.shields.io/github/actions/workflow/status/ariffazil/A-FORGE/governance-gate.yml?branch=main&label=governance%20gate&style=flat-square)](https://github.com/ariffazil/A-FORGE/actions/workflows/governance-gate.yml) [![secret scan](https://img.shields.io/github/actions/workflow/status/ariffazil/A-FORGE/secret-scan.yml?branch=main&label=secret%20scan&style=flat-square)](https://github.com/ariffazil/A-FORGE/actions/workflows/secret-scan.yml) [![workflow integrity](https://img.shields.io/github/actions/workflow/status/ariffazil/A-FORGE/00-workflow-integrity.yml?branch=main&label=workflow%20integrity&style=flat-square)](https://github.com/ariffazil/A-FORGE/actions/workflows/00-workflow-integrity.yml) [![main attest](https://img.shields.io/github/actions/workflow/status/ariffazil/A-FORGE/30-main-attest.yml?branch=main&label=main%20attest&style=flat-square)](https://github.com/ariffazil/A-FORGE/actions/workflows/30-main-attest.yml) [![npm lock](https://img.shields.io/github/actions/workflow/status/ariffazil/A-FORGE/npm-lock-invariant.yml?branch=main&label=npm%20lock&style=flat-square)](https://github.com/ariffazil/A-FORGE/actions/workflows/npm-lock-invariant.yml) [![external witness](https://img.shields.io/github/actions/workflow/status/ariffazil/A-FORGE/external-witness.yml?branch=main&label=external%20witness&style=flat-square)](https://github.com/ariffazil/A-FORGE/actions/workflows/external-witness.yml)

**Honest state** [![Current gate](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/ariffazil/A-FORGE/main/docs/state/badges/gate.json&style=flat-square)](#current-enforcement-model-measured) [![Tool registry](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/ariffazil/A-FORGE/main/docs/state/badges/tool-registry.json&style=flat-square)](#tool-discovery) [![Governance fidelity](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/ariffazil/A-FORGE/main/docs/state/badges/fidelity.json&style=flat-square)](#known-defects) [![Kernel MCP](https://img.shields.io/website?url=https%3A%2F%2Fmcp.arif-fazil.com%2Fhealth&label=kernel%20MCP&style=flat-square)](https://mcp.arif-fazil.com/mcp) [![Last commit](https://img.shields.io/github/last-commit/ariffazil/A-FORGE/main?style=flat-square)](https://github.com/ariffazil/A-FORGE/commits/main)

<sub>Each badge is read live from npm, a CI run or a generated state file. Red and grey badges stay visible on purpose: they show what is failing or not yet measured.</sub>

---

## What A-FORGE executes

- **Code:** inspect, patch, validate and stage repositories (LSP-gated edits, governed git, GitHub bridge)
- **Infrastructure:** containers, services, ports, deploys and fleet health (Docker, systemd, Caddy, sandbox lifecycle)
- **Security:** boundary scans, secret/pattern scanning, drift against the Machine Constitution
- **Web:** governed URL intake, federated search, SPA-aware extraction, browser actuation — evidence in, provenance out
- **Orchestration:** bounded multi-step execution — task compilation, composition bus, A2A fan-out, experience traces

Capability discovery does not grant capability use. Mutation requires the applicable runtime gates. Full domain detail with tool names: [`docs/README-FULL.md`](./docs/README-FULL.md) (if present) or `tools/list` on `:7072` — the wire is the catalog.

---

## 30-second proof (read-only)

Start the local gateway, or point at the live one on `:7072`:

```bash
npm ci && npm run build && npm start

# inspect the live registry — no session, no mutation
curl -sf http://localhost:7072/health | jq '{status, commit, tools_listed, stateless_tools}'
# → { "status": "healthy", "commit": "0758dac", "tools_listed": 99, "stateless_tools": 88 }   (probe 2026-12-13)

# the same check against the public address, no install needed
curl -sf https://forge.arif-fazil.com/health | jq '{status, deployed_commit, tool_count}'
# → { "status": "healthy", "deployed_commit": "e90d117", "tool_count": 99 }   (probe 2026-12-31)

curl -sf http://localhost:7072/tools/list | jq 'map({name, description})[:5]'
```

The refusal evidence is a **measured observation**, not a demo script: on 2026-10-11 a MUTATE-class call without presented authority was stopped by `A_THINK_GUARD` (`BUDGET: max_tools=0`). A runnable proof now exists (added 2026-12-13): `npm run proof:unauthorized-mutation-refusal` builds the project and runs 7 hermetic tests showing that `forge_git` and `forge_shell` return `allowed:false` in FAST, THINK and GOVERN mode (DENY or HOLD, never ALLOW) and that the MCP error carries `gate=A_THINK_GUARD`. It proves the guard layer only: not SEAL binding, not identity, and not tools without an affordance card (those are passed to the action classifier by design, `aThinkGuard.ts:407`).

---

## Current enforcement model (measured)

```
Request
→ classify action          (action class)
→ assign budget            (leases · BUDGET gates)
→ A_THINK_GUARD            (refusal path — MEASURED 2026-10-11)
→ execute or refuse
→ telemetry + receipt      (FIDELITY NOT YET PROVEN)
```

**What is measured:** deterministic refusal of an unauthorised MUTATE-class call through action-class and budget enforcement.

**What is not measured:** that every execution is bound to a genuine `SEAL` verdict, a verified human or agent identity, and a faithful, independently reconstructable receipt.

The intended 4-layer gate model and the Gödel Lock (A-FORGE cannot reach judge `666` or seal `999` — the executor never certifies its own output; `888` is the retired judge label): [`docs/GATE_MODEL.md`](./docs/GATE_MODEL.md).

## Target constitutional architecture (TARGET — not currently proven)

```
Signed actor
→ scoped proposal
→ independent judgment (arifOS)
→ transaction-bound authorization
→ leased execution
→ verified consequence
→ faithful receipt
→ external reconstruction
```

The gap between the two diagrams above is the honest state of this component.

---

## Known defects

Each defect is a measured observation (hand-audit 2026-10-11; receipts in [`CURRENT_VERIFIED_STATE.md`](./CURRENT_VERIFIED_STATE.md) where present):

| Defect | Consequence | Status |
|---|---|---|
| Invocation-telemetry writer has governance fields, but the registration wrapper never feeds them | `verdict`, `gate`, `refusal_cause` would not reach the ledger and a kernel HOLD would persist as `ok:true` | **Fixed in code, runtime not re-measured** — at `2039a5e` `withInvocationLog` (`src/infrastructure/metrics/invocationLog.ts:326-366`) reads the governance outcome, passes `verdict`/`gate`/`refusalCause`, and settles `ok:false` on a denial verdict (tests: `invocationLog.test.ts`). The 2026-10-25 ledger figure (331/331 `verdict:null`) predates this and has not been re-measured. |
| Refusal cause (`A_THINK_GUARD`) logged 0× | the ledger cannot explain why a refusal happened | **Open until re-measured** — the wrapper now passes `refusalCause` (see above) but the last measurement (2026-10-25: 0 of 22,492 lines) is older than that code. |
| `sessionGate.ts:315` inferred `verified` from `verdict === "SEAL"` | a verdict string is not identity evidence | **Fixed** (2026-10-25 probe) — inference removed at `sessionGate.ts:316-319`; `interfaces/mcp/core.ts:1488-89` binds identity only via `actor.actor_verified === true` |
| Default session ids manufactured with `SEAL-` prefix | `SEAL` label collision in this codebase | **Open** |
| No reproducible unauthorised-mutation refusal fixture | refusal is evidenced by observation, not by a runnable proof | **Fixed for the guard layer** (2026-12-13) — `npm run proof:unauthorized-mutation-refusal`, 7 tests; scope and limits stated in [30-second proof](#30-second-proof-read-only) |

---

## Tool discovery

```bash
curl -sf http://localhost:7072/health | jq .tools_listed      # the only count to quote
curl -sf http://localhost:7072/tools/list | jq '.[].name'
```

Machine projection: [`docs/state/forge-state.json`](./docs/state/forge-state.json) (generated by `scripts/generate_forge_state.py`).

**Live truth rule:** `tools/list` on `:7072` beats any static count in prose. If the badge, the README and the wire disagree, the wire wins.

Fabric sensors that keep declared and live capability in agreement (`forge_registry_status`, `forge_fingerprint_check`, `forge_surface_audit`): [`docs/CAPABILITY_FABRIC.md`](./docs/CAPABILITY_FABRIC.md). One law: **CAPABILITY ≠ AUTHORITY** — knowing a tool exists never implies permission to use it.

Observability surfaces (shell ledger, RSI control loop, world-model quality, evidence packets): [`docs/OBSERVABILITY.md`](./docs/OBSERVABILITY.md).

---

## Security and threat boundary

- A-FORGE is an **actuator**. It is not a public A2A mind and publishes no agent card by default.
- ACT ingress carries HMAC-SHA256 verification **on the transport path**; end-to-end identity binding is **not proven** (see Known Defects). Treat `verified` flags in session output as claims until the verdict-string inference defect is closed.
- Secret/pattern scanning runs before execution (L1 AMANAH); F13 consent-gated confirmations exist for irreversible classes (`forge_send_confirm`, `forge_transfer_confirm`).
- Production operations runbook (rebuild, `systemctl restart a-forge-mcp.service`, fleet checks): [`RUNBOOK.md`](./RUNBOOK.md).

---

## External Footprint & Discovery

A-FORGE is the execution plane of the arifOS federation and is publicly discoverable as part of the ecosystem.

- **Discoverable:** YES (GitHub repository, cataloged in Agentrust Awesome-AI-Governance)
- **Installable / Callable:** YES (Governed stdio & HTTP MCP endpoint)
- **Inspectable & Forkable:** YES
- **Independent Validation:** NOT YET ESTABLISHED

*Execution without a prior kernel SEAL verdict is strictly prohibited.*

Canonical Witness Ledger: [EXTERNAL_WITNESS_LEDGER.md](https://github.com/ariffazil/arifOS/blob/main/docs/EXTERNAL_WITNESS_LEDGER.md)

---

## The loop with arifOS

The whole federation is one loop: a human purpose is judged by arifOS, executed here, and then checked against reality. Only the middle of the loop belongs to A-FORGE.

```text
human purpose → agent proposal → arifOS judges ──SEAL──▶ A-FORGE executes ─▶ reality
      ▲                              │ HOLD / SABAR / VOID                      │
      │                              ▼                                          ▼
      └──── evidence, receipts ◀── review or stop        FRAME witnesses · CHRON compares · arifFlow records
```

Each link below is something you can check yourself. Status is what was observed on 2026-12-13, not what the design intends.

| Link | What exists | How to check | Status |
|---|---|---|---|
| arifOS reads A-FORGE | A read-only bridge limited to two tools, `forge_health_check` and `forge_probe`, pinned to a signed release | [`aforge_read_bridge.py`](https://github.com/ariffazil/arifOS/blob/main/arifosmcp/runtime/aforge_read_bridge.py); `curl -sf localhost:7072/health` | Code present. `:7072` answered `healthy`, commit `0758dac`. |
| A-FORGE asks arifOS | Approval and hold gates route to the kernel, not to a local ticket store | `src/application/approval/index.ts` (`CONSTITUTION_GATE = "arifOS:8088"`) | Code present. Not exercised end to end in this probe. |
| A `SEAL` verdict binds execution | The target design | [Known defects](#known-defects); [`docs/GATE_MODEL.md`](./docs/GATE_MODEL.md) | **Not proven.** Enforcement measured today is action class plus budget. |
| Receipts tell the truth | Invocation log with `verdict`, `gate`, `refusal_cause` fields | `invocationLog.ts`; the ledger itself | **Not proven.** Last measurement (2026-10-25): `verdict` null in 331 of 331 lines. Re-measure before quoting. |
| Reality is witnessed afterwards | FRAME observes, CHRON scores expectation against outcome, arifFlow processes receipts | Those components' own repositories | UNKNOWN from this repository. |

The same loop, with every component, is drawn in the [arifOS README](https://github.com/ariffazil/arifOS#how-the-federation-works). If the two pages disagree, the code and the live endpoints win.

## One federation, distinct responsibilities

The federation is a collaboration of specialized components. Each has one purpose and a boundary it must not cross.

| Component | The question it answers | Its boundary |
|---|---|---|
| Human sovereign (ARIF) | What matters, and what may ultimately happen? | Decides. The veto is final. |
| [arifOS](https://github.com/ariffazil/arifOS#readme) | May this action proceed? | Judges. Never carries out engineering changes itself. |
| [AAA](https://aaa.arif-fazil.com) | What deserves attention, and who should handle it? | Displays, routes and queues. Never judges, never executes. |
| **A-FORGE (this repository)** | How is an authorized action carried out? | Executes only under a SEAL verdict. Never authorizes itself. |
| [GEOX](https://github.com/ariffazil/GEOX) | What does physical reality tell us? | Computes evidence about the Earth. Never authorizes drilling or capital. |
| [WEALTH](https://wealth.arif-fazil.com) | What are the economic consequences and capital risks? | Computes. Never moves capital or authorizes trades. |
| [WELL](https://github.com/ariffazil/WELL) | How are the people and the machines holding up? | Reflects vitality. Never diagnoses or judges fitness. |
| [HERMES](https://hermes.arif-fazil.com) | Does meaning survive the crossing between the world and the federation? | Relays and translates signals at the boundary. Owns no constitutional plane. |
| [FRAME](https://github.com/ariffazil/FRAME) | What can actually be witnessed and verified? | Observes. Its output is evidence, never a verdict. |
| [CHRON](https://chron.arif-fazil.com/) | What did we expect, what happened, and what should change? | Tracks consequences through time and scores predictions against outcomes. |
| FED | Which AI capability fits this task? | Advises on inference routing. Grants no authority. |
| [arifFlow](https://github.com/ariffazil/arifFLOW) | Did the work leave an honest trace? | Metabolizes receipts. Never adjudicates. |
| VAULT999 | What governed record must be preserved? | Append-only ledger inside arifOS, written only through `arif_seal`. |

These are not competing authorities. GEOX, WEALTH and WELL supply domain intelligence. HERMES carries meaning at the boundary. FRAME supplies observational evidence. CHRON follows consequences. FED advises on inference. AAA coordinates attention. arifOS judges. A-FORGE executes. The human decides.

[arifOS FEDERATION_CONTRACT.md](https://github.com/ariffazil/arifOS/blob/main/FEDERATION_CONTRACT.md) is the ratified source for these boundaries. Whether a component is running, and what it can do right now, is a separate question that each component's own repository and live endpoint must answer. A name above links to the component's public page; source is public for some components and private for others.

## How the federation works

1. A human expresses an intention.
2. Agents clarify it, gather evidence and consult the domain intelligence that applies. They form a proposal that states its uncertainty, its possible consequences and the permissions it needs.
3. arifOS evaluates the proposal against the constitution.
4. An authorized proposal may be handed to A-FORGE, which executes inside the approved scope.
5. Execution produces evidence. FRAME witnesses what is observable. CHRON compares expectation with reality. arifFlow processes the operational receipts. VAULT999 keeps the governed record.
6. What was learned informs the next decision.

```mermaid
flowchart TD
    H[Human purpose and authority] --> HE[HERMES · meaning across the boundary]
    HE --> A[AAA · attention and coordination]
    A --> P[Agents · evidence and proposal]
    P --> J[arifOS · constitutional judgment]
    J -->|SEAL| X[A-FORGE · scoped execution]
    J -->|HOLD, SABAR or VOID| R[Review, restrict or stop]
    X --> W[Observable reality]
    X --> S[arif_seal · permanent record in VAULT999]
    W --> F[FRAME · witness]
    W --> C[CHRON · consequence over time]
    X --> M[arifFlow · operational receipts]
    F --> L[Verified evidence]
    C --> L
    M --> L
    L --> A
    R --> A
```

This diagram is a responsibility model, not a measured network topology. The loop closes only when the outcome has been checked against reality.

---

## Local development

```bash
git clone https://github.com/ariffazil/A-FORGE.git
cd A-FORGE
npm install && npm run build
npm start                 # HTTP gateway :7072
npm run mcp:stdio         # stdio transport for agent CLIs
npm test                  # full test suite
```

CI gates on every merge: **agentic-ci** (build/test/conformance) · **a-forge-boundary-guard** (authority ceiling enforcement — no tool may adjudicate) · **governance-gate** (kernel bridge contract). Dependabot runs unprivileged with constitutional package denylists requiring F13 review.

## License

**GNU Affero General Public License v3.0** (AGPL-3.0). Sovereign: **ARIF FAZ** (F13).

---

> *The hands never judge. The forge never self-authorizes.*
>
> **DITEMPA BUKAN DIBERI** — *Forged, Not Given.*

<!-- FEDERATION-STANDARD v2026-12-13 START :: 333-AGI federation alignment :: source: earlier audit rows kept as written + live probes 2026-12-13 :: previous: v2026-10-15 333-AGI audit :: source: organs.yaml + git + live probes -->
## 🔗 Federation Identity
| Field | Value |
|---|---|
| Organ | `a-forge` · CORE · execution_actuator |
| Ports | API 7071 · MCP 7072 |
| Unit | aforge units |
| Authority ceiling | EXECUTE_AFTER_SEAL |
| Public MCP | https://mcp.arif-fazil.com/mcp |
| Federation overview | The whole federation in plain language: [arifOS README](https://github.com/ariffazil/arifOS/blob/main/README.md), section "One federation, distinct responsibilities". The ratified boundaries are in [FEDERATION_CONTRACT.md](https://github.com/ariffazil/arifOS/blob/main/FEDERATION_CONTRACT.md). |
| Agent discovery (A2A) | https://aaa.arif-fazil.com/.well-known/agent.json - AAA owns the federation's single discovery card; no component publishes a competing copy |
| Flow graph | [FEDERATION_CONTRACT.md](https://github.com/ariffazil/arifOS/blob/main/FEDERATION_CONTRACT.md) section 4 authority chain and section 2 organ map (ratified, public). The older link to AAA's own mirror was not publicly readable (checked 2026-12-13). |
<!-- FEDERATION-STANDARD v2026-12-13 END -->
