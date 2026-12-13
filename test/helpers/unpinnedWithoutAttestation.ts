/**
 * Import FIRST in tests that use the real McpPolicyGate / server singleton.
 *
 * The gate fails closed when the release attestation file is missing, which is the normal state of a CI
 * runner. The tests that need a working gate are testing something else (lease scope, session policy), and
 * the provenance logic has its own tests (mcpPolicyGateProvenance.test.ts, injected fixtures). So: only when
 * no attestation exists, and only if the caller has not decided already, use the documented unpinned mode.
 * On the host, where the attestation exists, nothing changes and the real gate is exercised.
 */
import { existsSync } from "node:fs";

const attestationPath = process.env.AF_FORGE_RELEASE_ATTESTATION ?? "/var/lib/aforge/release-attestation.json";
if (!existsSync(attestationPath) && process.env.AF_FORGE_POLICY_UNPINNED === undefined) {
  process.env.AF_FORGE_POLICY_UNPINNED = "1";
}

export {};
