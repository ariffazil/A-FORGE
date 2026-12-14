/**
 * hostProvenance.ts — skip reason for tests that need the host's reviewed
 * MCP policy + signed release attestation.
 *
 * McpPolicyGate loads `/root/A-FORGE/config/mcp_policies.json` and verifies
 * it against `/var/lib/aforge/release-attestation.json` (signed with
 * `/etc/aforge/release-attestation.pub.pem`). Without those files it fails
 * closed by design, so any test asserting an ALLOW / sovereign verdict from a
 * default-constructed gate can only run on a host that carries them (the VPS).
 *
 * On a CI runner they are absent: the test is SKIPPED with the missing path
 * named, never silently passed. Same pattern as TransitionFirewall.test.ts.
 */
import { existsSync } from "node:fs";

export function hostProvenanceSkipReason(): string | false {
  if (process.env.AF_FORGE_POLICY_UNPINNED === "1") {
    return existsSync("/root/A-FORGE/config/mcp_policies.json")
      ? false
      : "host policy /root/A-FORGE/config/mcp_policies.json not available on this host";
  }
  const required = [
    "/root/A-FORGE/config/mcp_policies.json",
    process.env.AF_FORGE_RELEASE_ATTESTATION ?? "/var/lib/aforge/release-attestation.json",
    process.env.AF_FORGE_ATTESTATION_PUBKEY ?? "/etc/aforge/release-attestation.pub.pem",
  ];
  const missing = required.filter((p) => !existsSync(p));
  return missing.length === 0
    ? false
    : `host release provenance not available on this host (missing: ${missing.join(", ")})`;
}
