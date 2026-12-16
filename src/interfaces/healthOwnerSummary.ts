/**
 * Health owner lamp. A pure function of the health body's `ok` flag and the
 * identity stamp. Identity present is not enough: ok:false must not read GREEN
 * and must not claim service_healthy.
 */
export interface OwnerSummary {
  color: "GREEN" | "YELLOW" | "RED";
  reasons: string[];
}

export function buildOwnerSummary(ok: boolean, identityHash: string): OwnerSummary {
  const identity = (identityHash ?? "").trim();
  if (!identity || identity === "UNAVAILABLE") {
    return { color: "YELLOW", reasons: ["identity_missing"] };
  }
  if (!ok) {
    return { color: "RED", reasons: ["identity_present", "service_not_ok"] };
  }
  return { color: "GREEN", reasons: ["identity_present", "service_healthy"] };
}
