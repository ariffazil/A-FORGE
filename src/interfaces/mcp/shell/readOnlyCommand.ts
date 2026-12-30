/**
 * readOnlyCommand.ts — is this WHOLE command line read-only?
 *
 * The shell gates used to look at the first word only, so `ls; touch x`,
 * `echo x > f` and `ls $(touch x)` all counted as reads and skipped the
 * binding. This check reads the line the way `sh -c` does and says yes only
 * when every command in it is a known reader. Anything it cannot read with
 * certainty (substitution, here-docs, subshells, comments) is not a read.
 *
 * Callers AND it with their own rule, so it can only narrow what passes.
 */

/** Stands in for text the shell fills in later: variables, and globs that start a word. */
const UNKNOWN = "\u0000";

/**
 * Split a line into simple commands, each a list of words.
 * Returns null if any part writes a file, runs something nested, or is unclear.
 * Where dash and bash disagree, the reading that finds more commands wins.
 */
function splitPlainCommands(line: string): string[][] | null {
  if (line.includes(UNKNOWN)) return null;
  const commands: string[][] = [];
  let words: string[] = [];
  let word: string | null = null; // null = between words
  let bare = true; // no quotes or escapes in the current word
  let redirect: string | null = null; // operator still waiting for its target
  let ok = true;

  const endWord = () => {
    if (word === null) return;
    if (redirect === null) words.push(word);
    else if (redirect !== "<" && word !== "/dev/null" && !(redirect.endsWith("&") && /^\d$/.test(word))) ok = false;
    redirect = null;
    word = null;
    bare = true;
  };
  const endCommand = () => {
    endWord();
    if (redirect !== null) ok = false;
    if (words.length) commands.push(words);
    words = [];
  };
  /** Take the `$` at i. Returns the last index used, or -1 if it could run something. */
  const takeDollar = (i: number, quoted: boolean): number => {
    const variable = /^\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\}|[0-9?#$!@*-])/.exec(line.slice(i))?.[0];
    if (!variable && /[({[]/.test(line[i + 1] ?? "")) return -1;
    if (!variable && !quoted && /['"]/.test(line[i + 1] ?? "")) return -1;
    word = (word ?? "") + (variable ? UNKNOWN : "$");
    return i + (variable?.length ?? 1) - 1;
  };

  for (let i = 0; i < line.length && ok; i++) {
    const c = line[i];
    if (c === "\\") {
      const next = line[++i];
      if (next === undefined || next === "\n") return null; // a joined line can rebuild `$(`
      word = (word ?? "") + next;
      bare = false;
    } else if (c === "'") {
      const end = line.indexOf("'", i + 1);
      if (end < 0) return null;
      word = (word ?? "") + line.slice(i + 1, end);
      bare = false;
      i = end;
    } else if (c === '"') {
      word ??= "";
      bare = false;
      for (i++; line[i] !== '"'; i++) {
        if (i >= line.length || line[i] === "`") return null;
        if (line[i] === "\\" && line[i + 1] === "\n") return null;
        if (line[i] === "\\" && /[$`"\\]/.test(line[i + 1] ?? "")) word += line[++i];
        else if (line[i] === "$") {
          i = takeDollar(i, true);
          if (i < 0) return null;
        } else word += line[i];
      }
    } else if (c === "$") {
      i = takeDollar(i, false);
      if (i < 0) return null;
    } else if (c === " " || c === "\t") {
      endWord();
    } else if (c === "<" || c === ">") {
      const operator = /^(?:<<|<>|<&|<\(|<|>>|>\||>&|>\(|>)/.exec(line.slice(i))![0];
      if (/\(|<<|<>/.test(operator)) return null;
      if (bare && /^\d$/.test(word ?? "")) word = null; // the 2 in `2>`; dash takes one digit only
      endWord();
      if (redirect !== null) return null;
      redirect = operator;
      i += operator.length - 1;
    } else if (/[;|&\n]/.test(c)) {
      endCommand(); // `a &> f b` runs b in dash, so `&` always ends a command
    } else if (/[`()]/.test(c) || (c === "#" && word === null) || c < " " || c === "\x7f") {
      return null;
    } else {
      if (/[*?[{]/.test(c) && !word) word = UNKNOWN; // may expand to an option
      word = (word ?? "") + c;
    }
  }
  endCommand();
  return ok && commands.length ? commands : null;
}

type Rule = (args: string[]) => boolean;

const known = (args: string[]) => !args.some((a) => a.includes(UNKNOWN));
/** Reads only, unless an argument matches `bad`. */
const unless = (bad: RegExp): Rule => (args) => known(args) && !args.some((a) => bad.test(a));
/** What is left after the allowed options, or null if there is any other option. */
function operands(args: string[], flags: RegExp, takesValue = /$^/): string[] | null {
  if (!known(args)) return null;
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (takesValue.test(args[i])) i++;
    else if (args[i].startsWith("-") && !flags.test(args[i])) return null;
    else if (!args[i].startsWith("-")) rest.push(args[i]);
  }
  return rest;
}
const flagsOnly = (flags: RegExp): Rule => (args) => operands(args, flags)?.length === 0;

const anything: Rule = () => true;
const noOutputFile = unless(/^--ou/);
const SED_ADDRESS = String.raw`(?:\d+|\$|\/(?:[^\/\\\n]|\\.)+\/)`;
/** One print/delete/quit or one plain s///; no w, e, r or script files. */
const QUIET_SED = new RegExp(
  String.raw`^(?:(?:${SED_ADDRESS}(?:,(?:${SED_ADDRESS}|\+\d+))?)?[pdq=]` +
    String.raw`|s([\/|#,])(?:(?!\1)[^\\\n]|\\.)*\1(?:(?!\1)[^\\\n]|\\.)*\1[gpI\d]*)$`,
);

const GIT: Record<string, Rule> = {
  status: noOutputFile, log: noOutputFile, diff: noOutputFile, show: noOutputFile,
  blame: noOutputFile, shortlog: noOutputFile, describe: noOutputFile,
  "rev-parse": noOutputFile, "ls-files": noOutputFile,
  "ls-remote": unless(/^--(?:up|ex)|::/),
  branch: flagsOnly(/^(?:-[arv]+|--(?:list|all|remotes|verbose|show-current))$/),
  tag: (a) => !a.length || (/^(?:-l|--list)$/.test(a[0]) && operands(a, /^(?:-l|--list|-n\d*)$/) !== null),
  remote: (a) => flagsOnly(/^(?:-v|--verbose)$/)(a) || (a[0] === "get-url" && a.length === 2 && known(a)),
  config: (a) => /^(?:--get|--get-all|--list|-l)$/.test(a[0] ?? "") && operands(a.slice(1), /$^/) !== null,
  stash: (a) => /^(?:list|show)$/.test(a[0] ?? "") && noOutputFile(a),
  worktree: (a) => a[0] === "list",
};

/** Plain GET/HEAD over HTTP. No body, upload, config file, saved file or other protocol. */
const curl: Rule = (args) => {
  if (args.some((a) => /[\x00-\x1f]/.test(a))) return false; // a line break in a header can smuggle a request
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const value = args[i + 1] ?? "";
    if (/^(?:https?:\/\/|localhost[:/]|[\d.]+[:/])/i.test(a)) continue;
    if (/^(?:-[sSfLkiIv46]+|--(?:silent|show-error|fail|location|head|include|compressed))$/.test(a)) continue;
    if (/^(?:-[sSfLkiIv46]*m|--max-time|--connect-timeout|--retry)$/.test(a) && /^[\d.]+$/.test(value)) i++;
    else if (/^(?:-[sSfLkiIv46]*o|--output)$/.test(a) && value === "/dev/null") i++;
    else if (/^(?:-[sSfLkiIv46]*w|--write-out)$/.test(a) && !/^@|%output/.test(value)) i++;
    else if (/^(?:-H|--header)$/.test(a) && /^(?:accept|authorization|user-agent):/i.test(value)) i++;
    else if (/^(?:-X|--request)$/.test(a) && /^(?:GET|HEAD)$/.test(value)) i++;
    else return false;
  }
  return true;
};

const subcommands = (table: Record<string, Rule>): Rule => {
  const rules = new Map(Object.entries(table));
  return ([sub = "", ...rest]) => rules.get(sub)?.(rest) ?? false;
};
const onHost = unless(/^(?:-[^-]*[HM]|--(?:h|ma))/); // -H / -M act on another machine
const versionOnly: Rule = (a) => a.length === 1 && a[0] === "--version";

const READERS = new Map<string, Rule>([
  // No option of these writes a file or runs a program.
  ...("ls cat head tail wc grep stat df du ps whoami pwd which true false echo sha256sum md5sum jq " +
    "cut tr nl uname id who uptime free seq sleep basename dirname realpath readlink cal column " +
    "whereis type printenv").split(" ").map((p): [string, Rule] => [p, anything]),
  // These have one that does.
  ["rg", unless(/^--(?:pre|hostname-bin)/)],
  ["sort", unless(/^(?:-[^-]*o|--(?:o|co))/)],
  ["find", unless(/^-(?:delete|exec|ok|fprint|fls)/)],
  ["file", unless(/^(?:-[^-]*C|--c)/)],
  ["lsof", unless(/^[-+][^-]*D/)],
  ["printf", ([format = ""]) => !/^[-\u0000]/.test(format)],
  ["uniq", flagsOnly(/^-(?:[cdDuiz]+|[fsw]\d+)$/)],
  ["hostname", flagsOnly(/^-[AdfiIs]+$/)],
  ["env", (a) => a.length === 0],
  ["date", (a) =>
    operands(a, /^-(?:u|R|I.*|-(?:utc|iso-8601|rfc-|date=|reference=).*)$/, /^(?:-d|-r|--date|--reference)$/)
      ?.every((o) => o.startsWith("+")) ?? false],
  ["awk", (a) =>
    operands(a, /^-[Fv]./, /^-[Fv]$/)
      ?.every((o) => !/system|getline|[>@|]/.test(o.replace(/\|\|/g, ""))) ?? false],
  ["sed", (a) => QUIET_SED.test(operands(a, /^-[nErsuz]+$/)?.[0] ?? "")],
  ["git", subcommands(GIT)],
  ["systemctl", subcommands({ status: onHost, "is-active": onHost, "list-units": onHost })],
  ["docker", subcommands({ ps: anything, logs: anything })],
  ["curl", curl],
  ["node", versionOnly],
  ["python3", versionOnly],
]);

/** True only if every command on the line is a known reader and nothing is written. */
export function isReadOnlyCommandLine(line: string): boolean {
  const commands = splitPlainCommands(line);
  return commands !== null && commands.every(([program, ...args]) =>
    READERS.get(program.replace(/^(?:\/usr)?\/bin\//, ""))?.(args) ?? false);
}
