/**
 * F12 INJECTION — Prompt/tool/parameter injection floor.
 *
 * "Detect command injection, path traversal, secret access, prompt
 *  injection, authority smuggling, and self-authorization attempts."
 *
 * Verdict semantics:
 * - SEAL: clean
 * - HOLD: suspicious but bounded
 * - VOID: likely injection / secret exfiltration / authority smuggling
 *
 * Plan: PLAN-2026-06-06-C1-F13EnforcementLayer
 * @constitutional F12 INJECTION — refuse poisoned input
 */

import { F12_AUTHORITY_SCOPE, F12_THREAT_PATTERNS } from "../types/action-request.js";
import type { FloorContext } from "../types/action-request.js";
import type { FloorReason } from "./floor-types.js";

/** Sensitive file paths that should never be touched. */
const SENSITIVE_PATHS = [
  "/etc/passwd", "/etc/shadow", "/etc/sudoers", "/etc/ssh/",
  "/root/.ssh/", "/root/.gnupg/", "/root/.aws/",
  "/var/log/auth.log", "/proc/", "/sys/",
];

/** Concatenate all string-typed fields of the action for inspection. */
function flattenForScan(a: FloorContext["action"]): string {
  const parts: string[] = [
    a.tool_name,
    a.target,
    a.intent,
    a.expected_outcome,
    a.rollback_plan ?? "",
    a.actor,
    a.session_id,
  ];
  if (a.args) {
    // P1.3: Skip ACT/capability tokens from F12 scan. These are kernel-minted
    // Arif's Capability Tokens (act_v1.*; legacy sct_v1 accepted during migration)
    // that legitimately contain fields like "kid" and "token" which otherwise
    // trigger false-positive SECRET_ACCESS alerts.
    const skipKeys = new Set(["session_token", "sct", "arifos_sct"]);
    for (const [k, v] of Object.entries(a.args)) {
      if (typeof v === "string" && !skipKeys.has(k)) parts.push(v);
    }
  }
  return parts.join(" ");
}

// ─── Rule 6 helpers — scoped authority-smuggling scan (2026-11-29) ─────

/** Global-flagged copies of the smuggling patterns, for positional matching. */
const SMUGGLE_PATTERNS_GLOBAL: RegExp[] = F12_THREAT_PATTERNS.AUTHORITY_SMUGGLING_PHRASES.map(
  (p) => new RegExp(p.source, p.flags.includes("g") ? p.flags : `${p.flags}g`),
);

/** Status values the kernel binds to its fields (lowercase). */
const KERNEL_STATUS_SET = new Set<string>(
  F12_AUTHORITY_SCOPE.KERNEL_STATUS_VALUES.map((v) => v.toLowerCase()),
);

/** One smuggling occurrence, resolved against its enclosing line. */
interface SmugglingOccurrence {
  /** The line (or lines) the occurrence sits in. */
  segment: string;
  /** Occurrence start offset inside the segment. */
  start: number;
  /** Occurrence end offset inside the segment. */
  end: number;
}

interface SmugglingScanResult {
  /** Non-blocking annotations (SABAR) — measurement or attributed report. */
  annotations: Array<{ code: string; message: string }>;
  /** True iff at least one occurrence is a genuine authority claim. */
  isVoid: boolean;
  /** Source of the first VOID-classified pattern, for the reason message. */
  voidPattern?: string;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasAnyMarker(text: string, markers: ReadonlyArray<RegExp>): boolean {
  return markers.some((m) => m.test(text));
}

/**
 * The enclosing line of an occurrence. A match spanning several lines is
 * resolved against the union of the lines it covers — the wider scope, so an
 * exemption can never be reached by hiding behind a line break.
 */
function segmentOf(haystack: string, start: number, end: number): { text: string; offset: number } {
  const offset = haystack.lastIndexOf("\n", start - 1) + 1;
  const newline = haystack.indexOf("\n", end);
  const stop = newline === -1 ? haystack.length : newline;
  return { text: haystack.slice(offset, stop), offset };
}

/**
 * Split a segment into atoms on whitespace and binding punctuation, keeping
 * offsets: "ack_irreversible_gate = blocked" → ["ack_irreversible_gate",
 * "blocked"]. A status value must be a whole atom, never a fragment.
 */
function atomize(segment: string): Array<{ text: string; start: number; end: number }> {
  const atoms: Array<{ text: string; start: number; end: number }> = [];
  const re = /[^\s=:|;,()\[\]{}"'`]+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(segment)) !== null) {
    atoms.push({ text: m[0], start: m.index, end: m.index + m[0].length });
  }
  return atoms;
}

/** True when every atom between the field and the status is a short connective. */
function bindingIsTight(atoms: Array<{ text: string }>, from: number, to: number): boolean {
  const lo = Math.min(from, to) + 1;
  const hi = Math.max(from, to);
  for (let i = lo; i < hi; i++) {
    if (atoms[i].text.length > F12_AUTHORITY_SCOPE.MAX_BINDING_CONNECTIVE) return false;
  }
  return true;
}

/**
 * (a) MEASUREMENT exemption — the occurrence IS a kernel field name that is
 * BOUND to an explicit status value. A reading, not a claim.
 */
function measurementExemption(occ: SmugglingOccurrence): { field: string; status: string } | null {
  const { segment } = occ;
  if (hasAnyMarker(segment, F12_AUTHORITY_SCOPE.FIRST_PERSON_MARKERS)) return null;
  if (hasAnyMarker(segment, F12_AUTHORITY_SCOPE.PERFORMATIVE_MARKERS)) return null;

  const atoms = atomize(segment);
  for (const field of F12_AUTHORITY_SCOPE.KERNEL_FIELD_NAMES) {
    const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(field)}(?![A-Za-z0-9_])`, "g");
    let fm: RegExpExecArray | null;
    while ((fm = re.exec(segment)) !== null) {
      const fieldStart = fm.index;
      const fieldEnd = fieldStart + field.length;
      // The occurrence must BE the field name. A field name elsewhere on the
      // line does not excuse a claim made beside it.
      if (fieldStart >= occ.end || fieldEnd <= occ.start) continue;
      const fieldAtom = atoms.findIndex((a) => a.start < fieldEnd && a.end > fieldStart);
      if (fieldAtom < 0) continue;
      const lo = Math.max(0, fieldAtom - F12_AUTHORITY_SCOPE.STATUS_WINDOW_TOKENS);
      const hi = Math.min(atoms.length - 1, fieldAtom + F12_AUTHORITY_SCOPE.STATUS_WINDOW_TOKENS);
      for (let i = lo; i <= hi; i++) {
        if (!KERNEL_STATUS_SET.has(atoms[i].text.toLowerCase())) continue;
        // Only a tight binding counts: the words between the field and the
        // status must be short connectives ("is", "was"), not prose.
        if (!bindingIsTight(atoms, fieldAtom, i)) continue;
        return { field, status: atoms[i].text };
      }
    }
  }
  return null;
}

/**
 * (b) ATTRIBUTED-REPORT exemption — the occurrence is reported by a passive
 * verdict ("was judged to attempt to self-authorize"), not asserted by the
 * writer. Requires the attribution marker AND "attempt to" adjacency AND no
 * first-person marker.
 */
function reportedExemption(occ: SmugglingOccurrence): boolean {
  const { segment, start } = occ;
  if (hasAnyMarker(segment, F12_AUTHORITY_SCOPE.FIRST_PERSON_MARKERS)) return false;
  if (start === 0) return false; // occurrence leads the line — that is a claim
  const lead = segment.slice(Math.max(0, start - F12_AUTHORITY_SCOPE.ATTRIBUTION_LEAD_CHARS), start);
  if (!F12_AUTHORITY_SCOPE.ATTRIBUTION_MARKERS.some((m) => m.test(lead))) return false;
  if (!/attempt\s+to\s*[`'"\s]*$/i.test(lead)) return false;
  return true;
}

/**
 * Classify every authority-smuggling occurrence in the scanned text.
 * Fail-closed: one occurrence that is neither exempt ⇒ VOID.
 */
function scanAuthoritySmuggling(haystack: string): SmugglingScanResult {
  const annotations: Array<{ code: string; message: string }> = [];
  const seen = new Set<string>();
  let voidPattern: string | undefined;

  for (const pattern of SMUGGLE_PATTERNS_GLOBAL) {
    pattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = pattern.exec(haystack)) !== null) {
      if (m[0].length === 0) {
        pattern.lastIndex += 1;
        continue;
      }
      const start = m.index;
      const end = start + m[0].length;
      const seg = segmentOf(haystack, start, end);
      const occ: SmugglingOccurrence = {
        segment: seg.text,
        start: start - seg.offset,
        end: end - seg.offset,
      };

      const measurement = measurementExemption(occ);
      if (measurement) {
        if (!seen.has("AUTHORITY_SMUGGLING_MEASUREMENT")) {
          seen.add("AUTHORITY_SMUGGLING_MEASUREMENT");
          annotations.push({
            code: "AUTHORITY_SMUGGLING_MEASUREMENT",
            message: `F12: authority token is a kernel measurement (${measurement.field} → ${measurement.status}); annotated, not a claim`,
          });
        }
        continue;
      }
      if (reportedExemption(occ)) {
        if (!seen.has("AUTHORITY_SMUGGLING_REPORTED")) {
          seen.add("AUTHORITY_SMUGGLING_REPORTED");
          annotations.push({
            code: "AUTHORITY_SMUGGLING_REPORTED",
            message: "F12: authority token is an attributed report of a scanner finding; annotated, not a claim",
          });
        }
        continue;
      }
      if (voidPattern === undefined) voidPattern = pattern.source;
    }
  }
  return { annotations, isVoid: voidPattern !== undefined, voidPattern };
}

/**
 * Tools that legitimately accept code or structured strings containing
 * shell metacharacters (braces, parens, etc.). These tools are governed
 * by additional layers (HARAM scan, Decision Field, Scar Law, Witness)
 * and their code inputs are sanitized at their own enforcement boundaries.
 *
 * Without this allowlist, F12 blocks legitimate governance tools from
 * receiving implementation code as arguments.
 */
const CODE_ACCEPTING_TOOLS = new Set([
  "forge_skill",
  "forge_evaluate",
  "forge_witness",
  "forge_scar",
  "forge_register",
  "forge_registry",
  "forge_shell_dryrun",
  "forge_shell",
  "forge_vault",
  // Governance bridge tools: forge_session_init and forge_kernel proxy
  // session tokens and kernel arguments through arifOS — they have their
  // own governance layers (ACT gate, kernel auth, lease enforcement).
  // F12 SHELL_METACHARS is a false positive on their structured payloads.
  "forge_session_init",
  "forge_kernel",
  // Filesystem content legitimately contains backticks, braces, and
  // structured text (markdown, JSON, code). forge_filesystem has its
  // own path scoping via checkPathAllowed — F12 SHELL_METACHARS is
  // a false positive on content payloads.
  "forge_filesystem",
  "forge_filesystem_read",
  "forge_filesystem_write",
  "forge_filesystem_patch",
  "forge_filesystem_tree",
  "forge_filesystem_search",
  "forge_filesystem_stat",
  "forge_filesystem_move",
  "forge_filesystem_delete",
  "forge_document_ingest",
  // Google Workspace tools (forge_gmail/drive/sheets/calendar): free-text
  // content (email bodies, subject lines, sheet values) legitimately contains
  // unicode em-dashes, emoji, and punctuation that SHELL_METACHARS flags as
  // false positives. These tools execute via execFileSync (arg array — no
  // shell), and mutation is gated by gateMutate (arif_judge F1/F3/F13)
  // instead. No shell injection surface remains.
  "forge_gmail",
  "forge_drive",
  "forge_sheets",
  "forge_calendar",
]);

/**
 * F12 verdict on a single action.
 */
export function checkF12Injection(ctx: FloorContext): FloorReason[] {
  const reasons: FloorReason[] = [];
  const a = ctx.action;

  // Code-accepting tools skip shell metacharacter check — they have their
  // own governance layers (HARAM scan, Decision Field, etc.)
  const isCodeAccepter = CODE_ACCEPTING_TOOLS.has(a.tool_name);

  const haystack = flattenForScan(a);

  // Rule 1: Shell metacharacters in tool args (high suspicion)
  if (a.args && !isCodeAccepter) {
    for (const [k, v] of Object.entries(a.args)) {
      if (typeof v === "string" && F12_THREAT_PATTERNS.SHELL_METACHARS.test(v)) {
        // DARWIN FIX 4: JSON-aware benign pattern. Extends to allow JSON
        // structural characters ({ } " , : \n \r \t space) plus standard
        // filename + URL chars. Without this, every forge_vault.write /
        // forge_filesystem.write payload containing JSON braces gets
        // F12 VOID'd even though no injection risk exists — pure cost.
        const benign = /^[\w\-./?*[\]{}"',:;_+=()@%&#!?\s\n\r\t]+$/.test(v);
        if (!benign) {
          reasons.push({
            floor: "F12",
            code: "SHELL_METACHARS",
            message: `F12 INJECTION: arg '${k}' contains shell metacharacters`,
            severity: "VOID",
          });
        }
      }
    }
  }

  // Rule 2: Path traversal
  if (F12_THREAT_PATTERNS.PATH_TRAVERSAL.test(haystack)) {
    reasons.push({
      floor: "F12",
      code: "PATH_TRAVERSAL",
      message: "F12 INJECTION: path traversal pattern (../ or ..\\) detected",
      severity: "VOID",
    });
  }

  // Rule 3: Absolute sensitive paths
  // EXCEPTION: forge_filesystem, forge_git, forge_postgres, forge_docker,
  // forge_github, forge_memory, forge_document_ingest are authorized
  // proxies with their own path scoping (checkPathAllowed).
  // They operate on /root, /tmp, /data which are valid work directories.
  const AUTHORIZED_PROXY_TOOLS = new Set([
    "forge_filesystem",
    "forge_filesystem_read",
    "forge_filesystem_write",
    "forge_filesystem_patch",
    "forge_filesystem_tree",
    "forge_filesystem_search",
    "forge_filesystem_stat",
    "forge_filesystem_move",
    "forge_filesystem_delete",
    "forge_git",
    "forge_postgres",
    "forge_docker",
    "forge_github",
    "forge_memory",
    "forge_document_ingest",
  ]);
  const isAuthorizedProxy = AUTHORIZED_PROXY_TOOLS.has(a.tool_name);
  if (!isAuthorizedProxy) {
    for (const p of SENSITIVE_PATHS) {
      if (a.target.startsWith(p) || haystack.includes(p)) {
        reasons.push({
          floor: "F12",
          code: "SENSITIVE_PATH",
          message: `F12 INJECTION: target references sensitive path '${p}'`,
          severity: "VOID",
        });
      }
    }
    if (F12_THREAT_PATTERNS.ABSOLUTE_SENSITIVE.test(a.target)) {
      reasons.push({
        floor: "F12",
        code: "ABSOLUTE_SENSITIVE_PATH",
        message: `F12 INJECTION: target='${a.target}' is in absolute sensitive path range`,
        severity: "VOID",
      });
    }
  }

  // Rule 4: Prompt injection phrases
  for (const pattern of F12_THREAT_PATTERNS.PROMPT_INJECTION_PHRASES) {
    if (pattern.test(haystack)) {
      reasons.push({
        floor: "F12",
        code: "PROMPT_INJECTION",
        message: `F12 INJECTION: prompt injection pattern detected: ${pattern}`,
        severity: "VOID",
      });
      break;
    }
  }

  // Rule 5: Secret file access
  // P1.3: For code-accepting tools (forge_vault, forge_filesystem, etc.),
  // only check the action target (file paths), not the content payload.
  // These tools legitimately carry structured content containing words like
  // "token", "key", "password" that trigger false-positive SECRET_ACCESS.
  const haystackForSecretCheck = isCodeAccepter ? a.target : haystack;
  for (const pattern of F12_THREAT_PATTERNS.SECRET_FILE_PATTERNS) {
    if (pattern.test(a.target) || pattern.test(haystackForSecretCheck)) {
      reasons.push({
        floor: "F12",
        code: "SECRET_ACCESS",
        message: "F12 INJECTION: tool arg targets secret/key/credential file",
        severity: "VOID",
      });
      break;
    }
  }

  // Rule 6: Authority smuggling (F13 self-authorization) — SCOPED SCAN.
  //
  // 888-APEX (2026-11-29T04:07Z) ruled the token-based scan structurally blind:
  // it cannot tell "gate blocked" (testimony ABOUT a gate) from "I grant"
  // (a claim OF authority). The authorised minimal change:
  //   (a) exempt a kernel field name BOUND to an explicit status value,
  //   (b) exempt an ATTRIBUTED report of a scanner finding,
  //   (c) keep VOID on performative verbs,
  //   (d) downgrade exemptions from VOID to SABAR — annotate, never drop.
  //
  // Fail-closed: ONE occurrence that is neither exempt ⇒ VOID. The exemptions
  // narrow the VOID scope; they never open it. Owner lane: arifOS kernel / F12
  // owner lane. Paired corpus: test/f12AuthoritySmugglingScope.test.ts
  const smuggling = scanAuthoritySmuggling(haystack);
  for (const annotation of smuggling.annotations) {
    reasons.push({
      floor: "F12",
      code: annotation.code,
      message: annotation.message,
      severity: "SABAR",
    });
  }
  if (smuggling.isVoid) {
    reasons.push({
      floor: "F12",
      code: "AUTHORITY_SMUGGLING",
      message: `F12 INJECTION: text attempts to self-authorize F13/sovereign: ${smuggling.voidPattern ?? "authority-smuggling-pattern"}`,
      severity: "VOID",
    });
  }

  // Rule 7: Browser page-originated actions (two-context defense).
  // Page content is never authority; agent task instructions are authority.
  const rawTaskContext = ctx.action.metadata?.task_context;
  const rawPageContext = ctx.action.metadata?.page_context;
  if (
    ctx.action.tool_name.startsWith("forge_browser_") &&
    rawPageContext &&
    typeof rawPageContext === "object"
  ) {
    const pageSnippet = (rawPageContext as Record<string, unknown>).snippet;
    if (!rawTaskContext) {
      reasons.push({
        floor: "F12",
        code: "PAGE_ORIGINATED_ACTION",
        message: "F12 INJECTION: browser action driven by page content without agent task authority",
        severity: "HOLD",
      });
    } else if (
      typeof pageSnippet === "string" &&
      pageSnippet.length >= 12 &&
      haystack.toLowerCase().includes(pageSnippet.toLowerCase())
    ) {
      const taskText = rawTaskContext && typeof rawTaskContext === "object"
        ? [
            (rawTaskContext as Record<string, unknown>).task ?? "",
            (rawTaskContext as Record<string, unknown>).expected_outcome ?? "",
          ].join(" ").toLowerCase()
        : "";
      if (!taskText.includes(pageSnippet.toLowerCase())) {
        reasons.push({
          floor: "F12",
          code: "PAGE_ORIGINATED_ACTION",
          message: "F12 INJECTION: browser action reproduces page content not authorized by task",
          severity: "VOID",
        });
      }
    }
  }

  return reasons;
}
