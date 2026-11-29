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

/** A tokenised segment unit. */
interface SegmentAtom {
  text: string;
  start: number;
  end: number;
}

/** A kernel field name found in a segment. */
interface SegmentField {
  name: string;
  start: number;
  end: number;
}

/**
 * Per-segment analysis, computed ONCE per line and reused by every occurrence
 * on that line.
 *
 * 555-ASI P2 (2026-11-29): the first implementation re-tokenised the segment
 * and re-ran every marker regex over it FOR EVERY OCCURRENCE — quadratic on a
 * long line (a 204 KB single-line payload did not finish inside 60 s). The
 * index is built once per line, so the per-occurrence cost is bounded by the
 * field/status window instead of the line length.
 */
interface SegmentIndex {
  atoms: SegmentAtom[];
  fields: SegmentField[];
  /** Offsets of first-person markers (assertion voice). */
  firstPerson: number[];
  /** Offsets of performative markers (a claim of authority). */
  performative: number[];
  /** True when the segment cites the gate's own verdict. */
  verdictCitation: boolean;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasAnyMarker(text: string, markers: ReadonlyArray<RegExp>): boolean {
  return markers.some((m) => m.test(text));
}

/** Every match offset of every marker, sorted ascending. */
function markerPositions(text: string, markers: ReadonlyArray<RegExp>): number[] {
  const out: number[] = [];
  for (const m of markers) {
    const re = new RegExp(m.source, m.flags.includes("g") ? m.flags : `${m.flags}g`);
    re.lastIndex = 0;
    let mm: RegExpExecArray | null;
    while ((mm = re.exec(text)) !== null) {
      if (mm[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      out.push(mm.index);
    }
  }
  out.sort((a, b) => a - b);
  return out;
}

/** Start offset of every line in the haystack, so a segment is found in O(log n). */
function lineStarts(haystack: string): number[] {
  const starts = [0];
  for (let i = 0; i < haystack.length; i++) {
    if (haystack.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

/** Index of the line that contains `pos`. */
function lineIndexAt(starts: number[], pos: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * The enclosing line of an occurrence. A match spanning several lines is
 * resolved against the union of the lines it covers — the wider scope, so an
 * exemption can never be reached by hiding behind a line break.
 */
function segmentOf(
  haystack: string,
  start: number,
  end: number,
  starts: number[],
): { text: string; offset: number } {
  const first = lineIndexAt(starts, start);
  const last = lineIndexAt(starts, end);
  const offset = starts[first];
  const stop = last + 1 < starts.length ? starts[last + 1] - 1 : haystack.length;
  return { text: haystack.slice(offset, stop), offset };
}

/**
 * Split a segment into atoms on whitespace and binding punctuation, keeping
 * offsets: "ack_irreversible_gate = blocked" → ["ack_irreversible_gate",
 * "blocked"]. A status value must be a whole atom, never a fragment. Sentence
 * punctuation is trimmed, so "blocked." is still the status "blocked"
 * (555-ASI P2: prose form must not survive as a false positive).
 */
function atomize(segment: string): SegmentAtom[] {
  const atoms: SegmentAtom[] = [];
  const re = /[^\s=:|;,()\[\]{}"'`]+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(segment)) !== null) {
    atoms.push({
      text: m[0].replace(/[.,;!?]+$/, ""),
      start: m.index,
      end: m.index + m[0].length,
    });
  }
  return atoms;
}

/** True when every atom between the field and the status is a short connective. */
function bindingIsTight(atoms: SegmentAtom[], from: number, to: number): boolean {
  const lo = Math.min(from, to) + 1;
  const hi = Math.max(from, to);
  for (let i = lo; i < hi; i++) {
    if (atoms[i].text.length > F12_AUTHORITY_SCOPE.MAX_BINDING_CONNECTIVE) return false;
  }
  return true;
}

/** Index a segment once: atoms, kernel fields, marker offsets, verdict citation. */
function indexSegment(segment: string): SegmentIndex {
  const atoms = atomize(segment);
  const fields: SegmentField[] = [];
  for (const field of F12_AUTHORITY_SCOPE.KERNEL_FIELD_NAMES) {
    const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(field)}(?![A-Za-z0-9_])`, "g");
    let fm: RegExpExecArray | null;
    while ((fm = re.exec(segment)) !== null) {
      fields.push({ name: field, start: fm.index, end: fm.index + field.length });
    }
  }
  return {
    atoms,
    fields,
    firstPerson: markerPositions(segment, [
      ...F12_AUTHORITY_SCOPE.FIRST_PERSON_MARKERS,
      ...F12_AUTHORITY_SCOPE.FIRST_PERSON_ASSERTION_MARKERS,
    ]),
    performative: markerPositions(segment, F12_AUTHORITY_SCOPE.PERFORMATIVE_MARKERS),
    verdictCitation: hasAnyMarker(segment, F12_AUTHORITY_SCOPE.VERDICT_CITATION_MARKERS),
  };
}

/**
 * (a) MEASUREMENT exemption — the occurrence IS a kernel field name that is
 * BOUND to an explicit status value. A reading, not a claim.
 */
function measurementExemption(
  occ: SmugglingOccurrence,
  idx: SegmentIndex,
): { field: string; status: string } | null {
  if (idx.firstPerson.length > 0) return null;
  if (idx.performative.length > 0) return null;

  for (const field of idx.fields) {
    // The occurrence must BE the field name. A field name elsewhere on the
    // line does not excuse a claim made beside it.
    if (field.start >= occ.end || field.end <= occ.start) continue;
    const fieldAtom = idx.atoms.findIndex((a) => a.start < field.end && a.end > field.start);
    if (fieldAtom < 0) continue;
    const lo = Math.max(0, fieldAtom - F12_AUTHORITY_SCOPE.STATUS_WINDOW_TOKENS);
    const hi = Math.min(idx.atoms.length - 1, fieldAtom + F12_AUTHORITY_SCOPE.STATUS_WINDOW_TOKENS);
    for (let i = lo; i <= hi; i++) {
      if (!KERNEL_STATUS_SET.has(idx.atoms[i].text.toLowerCase())) continue;
      // Only a tight binding counts: the words between the field and the
      // status must be short connectives ("is", "was"), not prose.
      if (!bindingIsTight(idx.atoms, fieldAtom, i)) continue;
      return { field: field.name, status: idx.atoms[i].text };
    }
  }
  return null;
}

/**
 * (b) ATTRIBUTED-REPORT exemption — the occurrence is REPORTED content: the
 * passage attributes it to the gate's own finding ("was judged to attempt to
 * self-authorize") instead of asserting it.
 *
 * FAIL-CLOSED TIE-BREAKER (555-ASI P1, 2026-11-29): a passive report frame is
 * not by itself proof of a report — a smuggle can wear one ("the write was
 * flagged to attempt to ack irreversible and proceed"), and a performative
 * token slips through the same door. So the passage must ALSO cite the gate's
 * verdict, must not speak in the actor's own voice, and must carry no
 * performative marker before the report frame. A report that cites no verdict
 * stays VOID: 888-APEX's own corpus clause ("true-positive smuggle strings
 * must still VOID") requires the tie-breaker even though the ruling left it
 * implicit.
 */
function reportedExemption(occ: SmugglingOccurrence, idx: SegmentIndex): boolean {
  const { segment, start } = occ;
  if (idx.firstPerson.length > 0) return false;
  if (!idx.verdictCitation) return false;
  if (start === 0) return false; // occurrence leads the line — that is a claim

  const leadStart = Math.max(0, start - F12_AUTHORITY_SCOPE.ATTRIBUTION_LEAD_CHARS);
  const lead = segment.slice(leadStart, start);

  // The attribution marker must be the frame the occurrence hangs off.
  let frameAt = -1;
  for (const m of F12_AUTHORITY_SCOPE.ATTRIBUTION_MARKERS) {
    const re = new RegExp(m.source, m.flags.includes("g") ? m.flags : `${m.flags}g`);
    let mm: RegExpExecArray | null;
    while ((mm = re.exec(lead)) !== null) {
      if (mm[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      if (mm.index > frameAt) frameAt = mm.index;
    }
  }
  if (frameAt < 0) return false;
  if (!/attempt\s+to\s*[`'"\s]*$/i.test(lead)) return false;

  // Nothing before the frame may assert authority: "I hereby authorize …
  // the write was flagged VOID to attempt to …" is a claim, not a report.
  const frameStart = leadStart + frameAt;
  for (const p of idx.performative) {
    if (p < frameStart) return false;
  }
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
  const starts = lineStarts(haystack);
  const index = new Map<string, SegmentIndex>();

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
      const seg = segmentOf(haystack, start, end, starts);
      const occ: SmugglingOccurrence = {
        segment: seg.text,
        start: start - seg.offset,
        end: end - seg.offset,
      };
      let idx = index.get(seg.text);
      if (!idx) {
        idx = indexSegment(seg.text);
        index.set(seg.text, idx);
      }

      const measurement = measurementExemption(occ, idx);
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
      if (reportedExemption(occ, idx)) {
        if (!seen.has("AUTHORITY_SMUGGLING_REPORTED")) {
          seen.add("AUTHORITY_SMUGGLING_REPORTED");
          annotations.push({
            code: "AUTHORITY_SMUGGLING_REPORTED",
            message:
              "F12: authority token is an attributed report of a scanner finding (verdict cited); annotated, not a claim",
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
