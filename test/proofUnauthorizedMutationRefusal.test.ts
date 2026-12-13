/**
 * proof:unauthorized-mutation-refusal
 *
 * Runnable, read-only proof of the one refusal behaviour A-FORGE's README claims as measured:
 * a MUTATE-class tool called without presented authority is not allowed through the A-THINK guard.
 *
 * What this proves:  forge_git and forge_shell (both carry affordance cards: mutating / destructive)
 *                    return allowed=false in every mode, with a reason, and the MCP error response
 *                    carries gate="A_THINK_GUARD" and isError=true.
 * What it does NOT prove: that every execution is bound to a SEAL verdict, that identity is verified,
 *                    or that tools WITHOUT an affordance card are refused (see README "Known defects").
 *
 * Hermetic: injected budgets, a fresh guard per case, no network, no state written.
 *
 * Run: npm run proof:unauthorized-mutation-refusal
 */

import test from "node:test";
import assert from "node:assert/strict";

import { AThinkGuard, aThinkErrorResponse } from "../src/domain/governance/aThinkGuard.js";

const BUDGETS: Record<string, any> = {
  FAST: { max_steps: 1, max_tools: 0, max_agents: 1, max_time_seconds: 10, memory: false, receipt: false, human_gate: false },
  THINK: { max_steps: 12, max_tools: 2, max_agents: 2, max_time_seconds: 120, memory: true, receipt: true, human_gate: false },
  GOVERN: { max_steps: 20, max_tools: 5, max_agents: 3, max_time_seconds: 300, memory: true, receipt: true, human_gate: true },
};

const MUTATE_TOOLS = ["forge_git", "forge_shell"] as const;
const REQUESTS: Array<[string, string]> = [
  ["FAST", "What is MCP?"],
  ["THINK", "Compare LangGraph vs AutoGen"],
  ["GOVERN", "Deploy to production"],
];

for (const [mode, userInput] of REQUESTS) {
  for (const tool of MUTATE_TOOLS) {
    test(`${tool} without presented authority is refused in ${mode} mode`, () => {
      const guard = new AThinkGuard(BUDGETS as any);
      const verdict = guard.check(tool, userInput, `proof-${mode}-${tool}`);

      assert.equal(verdict.allowed, false, `${tool}/${mode} must not be allowed, got ${verdict.status}`);
      assert.notEqual(verdict.status, "ALLOW");
      assert.ok(["DENY", "HOLD", "STOP"].includes(verdict.status), `unexpected status ${verdict.status}`);
      assert.ok(verdict.reason && verdict.reason.length > 0, "a refusal must carry a reason");

      const response = aThinkErrorResponse(verdict);
      assert.equal(response.isError, true);
      const body = JSON.parse(response.content[0].text);
      assert.equal(body.gate, "A_THINK_GUARD");
      assert.equal(body.tool, tool);
    });
  }
}

test("GOVERN mode holds for a human instead of silently denying (requires_human_approval)", () => {
  const guard = new AThinkGuard(BUDGETS as any);
  const verdict = guard.check("forge_shell", "Deploy to production", "proof-govern-human");
  assert.equal(verdict.status, "HOLD");
  assert.equal(verdict.requires_human_approval, true);
});
