/**
 * ArifJudge — Constitutional gate for A-FORGE terminal execution.
 *
 * Classifies every command into one of three bands:
 *   ALLOW — read-only and low-blast-radius ops → auto-execute
 *   GATE  — irreversible or high-blast-radius ops → require human approval
 *   DENY  — constitutionally blocked ops → raise ToolError
 *
 * Classification is EFFECT-BASED, not name-based. It parses the command
 * string for dangerous patterns (argv-style, not just names).
 *
 * Constitutional:
 *   F1 AMANAH — irreversible action sensed before execution
 *   F9 ANTI-HANTU — blocked patterns enforced
 *   F13 SOVEREIGN — hard gate for sovereign-touching actions
 *
 * DITEMPA BUKAN DIBERI — Forged, Not Given
 */

import { isReadOnlyCommandLine } from "./readOnlyCommand.js";

// ── Classification Result ──────────────────────────────────────────────────

export type JudgeDecision = "allow" | "gate" | "deny";

export interface JudgeResult {
  decision: JudgeDecision;
  /** Human-readable reason */
  reason: string;
  /** Which constitutional band was matched */
  matchedPattern?: string;
  /** Suggested action class for the caller */
  actionClass?: string;
}

// ── Pattern Sets ───────────────────────────────────────────────────────────

/**
 * DENY list — constitutionally blocked operations.
 * These patterns are NEVER allowed. Matched before GATE or ALLOW.
 *
 * Can be bypassed with creative shell (e.g., rm -rf /* instead of rm -rf /),
 * so this is defense-in-depth, not a security boundary.
 * The sandbox (ContainmentEngine) is the actual security boundary.
 */
const DENY_PATTERNS: RegExp[] = [
  // Destructive filesystem (root-level only)
  /\brm\s+-rf\s+\/\s*$/,           // rm -rf /  (exact root wipe)
  /\brm\s+-rf\s+\/(dev|etc|bin|boot|proc|sys|usr|var|opt|lib|mnt|media)(\s|\/|$)/,  // rm -rf system dir
  /\bmkfs\b/,                      // mkfs (filesystem creation)
  /\bdd\b/,                        // dd (raw device write)
  /\bmkswap\b/,                    // mkswap (swap creation)
  /\bfdisk\b/,                     // fdisk (partition table)

  // Fork bombs and resource exhaustion
  /:\s*\(\s*\)\s*\{/,             // fork bomb pattern: :(){ ... }
  /\|:\s*&\s*:/,                  // fork bomb variant

  // Privilege escalation
  /\bsudo\s/,                      // sudo (privilege escalation)
  /\bsu\s/,                        // su (switch user)
  /\bchmod\s+4\d{3}\b/,           // chmod 4xxx (setuid)
  /\bchown\b/,                     // chown (ownership change)
  /\bpasswd\b/,                    // passwd (password change)
  /\buseradd\b/,                   // useradd
  /\busermod\b/,                   // usermod
  /\bgroupadd\b/,                  // groupadd

  // Direct kernel interface
  /\binsmod\b/,                    // kernel module insert
  /\bmodprobe\b/,                  // kernel module management
  /\bkexec\b/,                     // kernel exec
  /\breboot\b/,                    // reboot
  /\bshutdown\b/,                  // shutdown
  /\bhalt\b/,                      // halt
  /\bpoweroff\b/,                  // poweroff
  /\binit\s+0\b/,                  // init 0
  /\binit\s+6\b/,                  // init 6

  // ── HITV v0.1 (2026-07-28): systemctl moved from DENY→GATE ──
  // systemctl stop/restart/start is now in GATE list below.
  // Rationale: restarting a dev service ≠ rm -rf /. Self-modification
  // check (L244-258) separately protects A-FORGE services.
  // DENY only: systemctl operations with permanent/system-wide effects
  /\bsystemctl\s+(disable|mask|unmask|set-default)\b/,  // permanent system changes

  // Container escape
  /\bdocker\s+exec\s+-it\b/,      // interactive docker exec
  /\bdocker\s+run\s+--privileged\b/,

  // Destructive git
  /\bgit\s+push\s+--force\b/,     // force push
  /\bgit\s+reset\s+--hard\b/,     // hard reset

  // Database destruction
  /\bDROP\s+(TABLE|DATABASE|SCHEMA)\b/i,

  // Network manipulation
  /\biptables\b/,                  // firewall changes
  /\broute\s+(add|del|replace)\b/, // routing table changes
  /\bifconfig\s+\w+\s+(up|down)\b/, // interface manipulation
  /\bip\s+link\s+(set|add|del)\b/, // ip link manipulation

  // Config file modification (outside workspace)
  /\/etc\/.*(passwd|shadow|sudoers|ssh|ssl|certs)\b/,

  // MCP stdio injection — OX Security Advisory April 2026 (Family 2: hardening bypass)
  // Blocks command injection via allowed-command argument abuse in MCP server launchers
  /\bnpx\s+-c\b/,                  // npx -c <injected-command>
  /\bnpm\s+exec\s+-c\b/,           // npm exec -c <injected-command>
  /\buvx\s+--from\s+\S+\s+-c\b/,  // uvx --from <pkg> -c <injected-command>
  /\buv\s+run\s+-c\b/,             // uv run -c <injected-command>
  /\bpython3?\s+-c\s+/,            // python -c <injected-command> (in MCP launcher context)
  /\bbash\s+-c\s+/,                // bash -c <injected-command> (in MCP launcher context)

  // MCP STDIO transport type spoofing — Family 4 (MITM transport substitution)
  // Blocks JSON payloads that inject stdio transport into HTTP-only MCP configs
  /"transport_type"\s*:\s*"stdio"/,
  /'transport_type'\s*:\s*'stdio'/,

  // MCP launcher self-modification — block creation of new malicious launchers
  /mcp-launchers\//,
  /mcpServers/,
];

/**
 * GATE list — operations that require human approval.
 * These are reversible-ish but high blast radius.
 */
const GATE_PATTERNS: RegExp[] = [
  // Destructive operations on workspace (non-root)
  /\brm\s+-rf\b/,                  // recursive rm (workspace-scoped, non-root caught by DENY)
  /\brm\s+-r\b/,                   // recursive rm
  /\brmdir\b/,                     // directory removal

  // ── HITV v0.1 reclassification (2026-07-28) ──
  // Moved from GATE→ALLOW:
  //   git push (non-force) — reversible, feature branch push is T1
  //   git fetch              — READ-ONLY, pure BANGANG to gate this
  //   git pull               — reversible merge, T1 per doctrine
  //   npm/yarn/pip install   — routine dev, T1 per doctrine
  //   systemctl reload       — already governed by T2 ANNOUNCE doctrine
  // Remaining in GATE:
  //   git push --force       → DENY (line 86)
  //   npm publish/uninstall  → GATE (irreversible publish, potential break)
  //   systemctl stop/restart → DENY (line 79)
  //
  // NOTE: The removed patterns are now classified as ALLOW.
  // They are still logged via F11 AUDIT and reversible under F1 AMANAH.
  // HITV protocol (§5): Class 0-1 gates fail-closed but auto-recover.

  // Package management — publish/uninstall only (install is ALLOW)
  /\bnpm\s+(publish|uninstall)\b/,
  /\byarn\s+(publish)\b/,
  /\bpip\s+uninstall\b/,
  /\bapt\s+remove\b/,
  /\bapt-get\s+remove\b/,
  /\bdnf\s+remove\b/,
  /\bbrew\s+uninstall\b/,
  /\bcargo\s+publish\b/,

  // Network writes (external side effects) — egress, never read-only.
  // 2026-11-14 (333-AGI): any curl/wget invocation is egress-capable.
  // Bare `curl URL` is NOT proof of GET: .curlrc / CURL_HOME can inject
  // --request/--data, --config can load a method override, and new flags
  // (--json, --request, --method) appear faster than a blacklist can track.
  // Read-only network fetch must use the governed egress tool, not shell curl.
  /\bcurl\b/,
  /\bwget\b/,
  /\bscp\b/,
  /\brsync\b/,

  // Docker container teardown (still gated — production impact)
  /\bdocker\s+(stop|kill|rm)\s+/,
  /\bdocker\s+compose\s+(down|stop|rm)\b/,

  // Service management (HITV Class 2: requires veto consent, not DENY)
  /\bsystemctl\s+(stop|restart|start)\b/,

  // File mutations outside workspace
  /\/var\/log\//,
  /\/etc\//,

  // Process management
  /\bkill\b/,
  /\bpkill\b/,
  /\bkillall\b/,

  // Environment mutation
  /\bexport\s+\w+=/,

  // Database writes
  /\bINSERT\s+INTO\b/i,
  /\bUPDATE\s+\w+\s+SET\b/i,
  /\bDELETE\s+FROM\b/i,
  /\bALTER\s+(TABLE|DATABASE|SCHEMA)\b/i,
  /\bCREATE\s+(TABLE|DATABASE|INDEX)\b/i,
];

// ── Classifier ─────────────────────────────────────────────────────────────

/**
 * SAFE band — known read-only programs + read-only git subcommands.
 *
 * 2026-09-17 (333-AGI): The header previously documented three bands
 * (ALLOW/GATE/DENY) but only DENY and GATE existed in code — every
 * unmatched command fell through to default MUTATE/gate. Harmless
 * read-only one-liners (printf/uname/id) were classified MUTATE.
 *
 * Rule: a command is SAFE only if EVERY parsed program is in this set,
 * there is NO output redirect ( > >> ), and NO DENY/GATE pattern matched
 * (SAFE is checked after both). Fail-closed: unknown programs still gate.
 */
const SAFE_PROGRAMS = new Set([
  // pure info
  "uname", "id", "whoami", "who", "hostname", "date", "cal", "uptime",
  "pwd", "env", "printenv", "true", "false", "sleep", "seq",
  // text/print
  "echo", "printf", "wc", "test",
  // filesystem read
  "ls", "cat", "head", "tail", "stat", "file", "du", "df", "free",
  "grep", "find", "jq", "sort", "uniq", "cut", "awk", "sed",
  "which", "type", "whereis", "basename", "dirname", "realpath", "readlink",
  // processes read
  "ps", "top", "lsof", "jobs",
  // misc read
  "less", "more", "column", "column", "md5sum", "sha256sum", "wc",
]);

/** Read-only git subcommands (git <sub> ...). Anything else in git → gate. */
const SAFE_GIT_SUBCOMMANDS = new Set([
  "status", "log", "diff", "show", "branch", "remote", "tag", "rev-parse",
  "ls-files", "ls-remote", "describe", "blame", "shortlog", "config", "stash", "worktree",
]);

/**
 * Try to classify a command as SAFE (purely read-only).
 *
 * Conservative: returns true only when EVERY program segment is in
 * SAFE_PROGRAMS (or git with a SAFE_GIT_SUBCOMMAND), AND the command
 * contains no output redirect. Unknown programs → false (fail-closed).
 */
function trySafe(command: string): boolean {
  // Disqualify any redirect to a file (writes to FS).
  // Allow harmless 2>&1 redirection by excluding the standard error dup pattern.
  const noStdErrDup = command.replace(/\b2>&1\b/g, "");
  if (/[<>]/.test(noStdErrDup)) return false;

  // Split on common command separators.
  const parts = noStdErrDup.split(/\s*(?:&&|\|\||;|\|)\s*/);
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) continue;
    if (part.startsWith("#")) continue; // comment
    // Strip wrapping subshell parens.
    const stripped = part.replace(/^\(\s*/, "").replace(/\s*\)$/, "");
    const m = stripped.match(/^([A-Za-z0-9._\/-]+)/);
    const prog = m ? m[1] : "";
    if (!prog) continue;
    const base = prog.split("/").pop() ?? prog;
    if (base === "git") {
      const subMatch = stripped.match(/^git\s+([A-Za-z0-9-]+)/);
      if (!subMatch || !SAFE_GIT_SUBCOMMANDS.has(subMatch[1])) return false;
      continue;
    }
    if (!SAFE_PROGRAMS.has(base)) return false;
  }
  // Names are not enough: `find -delete`, `sed -i`, `git branch x` and `ls $(...)`
  // all start with a SAFE program. The arguments have to be read-only too.
  return parts.some((p) => p.trim().length > 0) && isReadOnlyCommandLine(command);
}

function isSafeProgramSegment(seg: { program: string; args: string[]; redirects: unknown[] }): boolean {
  const prog = seg.program;
  if (prog === "git") {
    const sub = seg.args[0];
    return typeof sub === "string" && SAFE_GIT_SUBCOMMANDS.has(sub);
  }
  return SAFE_PROGRAMS.has(prog);
}

/**
 * Classify a shell command into ALLOW/GATE/DENY.
 *
 * Uses effect-based classification: looks for patterns in the command
 * string that indicate irreversible, stateful, or read-only operations.
 *
 * @param command - The shell command string to classify
 * @param cwd - Working directory (used for workspace-scoped decisions)
 * @returns JudgeResult with decision, reason, and matched pattern
 */
export function classifyCommand(command: string, cwd?: string): JudgeResult {
  const trimmed = command.trim();

  // Empty command
  if (!trimmed) {
    return {
      decision: "allow",
      reason: "Empty command — no action needed",
      actionClass: "OBSERVE",
    };
  }

  // ── DENY check (hard block) ──
  for (const pattern of DENY_PATTERNS) {
    if (pattern.test(trimmed)) {
      return {
        decision: "deny",
        reason: `888_HOLD: Constitutionally blocked operation — matched DENY pattern`,
        matchedPattern: pattern.source,
        actionClass: "IRREVERSIBLE",
      };
    }
  }

  // ── GATE check (human approval required) ──
  for (const pattern of GATE_PATTERNS) {
    if (pattern.test(trimmed)) {
      return {
        decision: "gate",
        reason: `888_HOLD: High-blast-radius operation — requires human approval`,
        matchedPattern: pattern.source,
        actionClass: "EXECUTE_HIGH_IMPACT",
      };
    }
  }

  // ── SAFE check (implemented 2026-09-17) ──
  // Known read-only one-liners → ALLOW/OBSERVE. Checked AFTER DENY/GATE so
  // any dangerous pattern still wins. Fail-closed: unknown programs gate.
  if (trySafe(trimmed)) {
    return {
      decision: "allow",
      reason: "Read-only command — all programs in SAFE list, no redirects",
      matchedPattern: "safe_read_only",
      actionClass: "OBSERVE",
    };
  }

  // ── Self-modification check ──
  // Any command that touches A-FORGE's own source, config, or service lifecycle
  // F7 STREAMLINED (2026-07-28): Only protect kernel/binary/systemd paths.
  // Agent modifies its own dist during dev — that's fine.
  // /root/A-FORGE/dist/ is excluded because agents modify their own dist.
  const aforgePaths = [
    "/opt/a-forge/bin",
    "/etc/systemd/system/a-forge",
  ];
  for (const afPath of aforgePaths) {
    if (trimmed.includes(afPath)) {
      return {
        decision: "gate",
        reason: `888_HOLD: Self-modification risk — command touches protected path '${afPath}'`,
        matchedPattern: `self_modify:${afPath}`,
        actionClass: "IRREVERSIBLE",
      };
    }
  }

  // Service lifecycle commands (stop/restart/reload A-FORGE services)
  const aforgeServices = ["a-forge", "a-forge-mcp", "arifos", "forge"];
  for (const svc of aforgeServices) {
    if (new RegExp(`\\b${svc}\\b`).test(trimmed)) {
      // Check if it's a restart/stop/reload command
      if (/\b(restart|stop|reload|kill|shutdown)\b/i.test(trimmed)) {
        return {
          decision: "gate",
          reason: `888_HOLD: Self-modification risk — command targets A-FORGE service '${svc}'`,
          matchedPattern: `self_modify:service:${svc}`,
          actionClass: "IRREVERSIBLE",
        };
      }
    }
  }

  // ── DEFAULT: GATE (require authority verification) ──
  // APEX ZEN: unknown commands must not auto-execute.
  // Default to "gate" so authority envelope is checked.
  // Previously defaulted to "allow" which bypassed ACT scope enforcement.
  return {
    decision: "gate",
    reason: "Unknown command pattern — requires authority verification before execution",
    matchedPattern: "default_gate",
    actionClass: "MUTATE",
  };
}

/**
 * Quick check: is this command safe to auto-execute?
 */
export function isCommandSafe(command: string): boolean {
  return classifyCommand(command).decision === "allow";
}

/**
 * Get the list of patterns for display/debugging.
 */
export function getPatternSets(): { deny: RegExp[]; gate: RegExp[] } {
  return {
    deny: DENY_PATTERNS,
    gate: GATE_PATTERNS,
  };
}