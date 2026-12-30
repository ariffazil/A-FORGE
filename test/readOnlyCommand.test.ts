import test from "node:test";
import assert from "node:assert/strict";
import { evaluateConstitutionalBind, isReadOnlyCommand } from "../src/interfaces/mcp/constitutionalBind.js";
import { classifyCommand } from "../src/interfaces/mcp/shell/arifJudge.js";
import { isReadOnlyCommandLine } from "../src/interfaces/mcp/shell/readOnlyCommand.js";

/**
 * Failure this pins: the gates looked at the first word only, so a change placed
 * after a harmless word counted as a read and reached the executor unbound.
 */
const DISGUISED = [
  "ls; touch /tmp/x",
  "ls;touch /tmp/x",
  "ls\ntouch /tmp/x",
  "ls & touch /tmp/x",
  "git status && touch /tmp/x",
  "ls || touch /tmp/x",
  "ls &>/dev/null touch /tmp/x", // dash runs touch
  "echo hi > /tmp/x",
  "echo hi >> /tmp/x",
  "echo hi 2>/tmp/x",
  "echo hi >&/tmp/x",
  "cat /dev/null >| /tmp/x",
  "echo hi | tee /tmp/x",
  "ls $(touch /tmp/x)",
  'echo "$(touch /tmp/x)"',
  "ls `touch /tmp/x`",
  "echo $\\\n(touch /tmp/x)",
  "echo ${x:=$(touch /tmp/x)}",
  "cat <(touch /tmp/x)",
  "echo x | sh",
  "ls # it's\ntouch /tmp/x\n#'",
  "echo hi; bash /tmp/run.sh",
  "ls | xargs rm",
  "ls | sort -o /tmp/x",
  "ls | uniq - /tmp/x",
  "ls | sed -i s/a/b/ f",
  "cat f | sed 's/a/b/w /tmp/x'",
  "cat f | sed 's/a/b/e'",
  "cat f | awk '{print > \"/tmp/x\"}'",
  "cat f | awk 'BEGIN{system(\"touch /tmp/x\")}'",
  "ls; find . -delete",
  "ls; find . -exec rm {} +",
  "git diff --output=/tmp/x",
  "git log --output /tmp/x",
  "rg --pre /tmp/run.sh foo",
  "date -s 2020-01-01",
  "date 010100002020",
  "date 01010000>/dev/null", // dash keeps the digits as an argument
  "curl -s -X POST http://127.0.0.1:1/x",
  "curl -s -d a=1 http://127.0.0.1:1/x",
  "curl -s -o /tmp/x http://127.0.0.1:1/x",
  "curl -s -K /tmp/cfg",
  "curl -s -w '%output{/tmp/x}hi' http://127.0.0.1:1/x",
  "curl -s gopher://127.0.0.1:6379/_FLUSHALL",
  "curl -s -H 'Accept: x\r\n\r\nPOST /x HTTP/1.1' http://127.0.0.1:1/x",
  "systemctl status x; systemctl stop x",
  "systemctl status -H root@elsewhere x",
];

for (const command of DISGUISED) {
  test(`needs a binding: ${JSON.stringify(command)}`, () => {
    for (const tool of ["forge_shell", "forge_shell_dryrun"]) {
      const verdict = evaluateConstitutionalBind(tool, { command });
      assert.equal(verdict.blocked, true);
      assert.equal(verdict.blocked && verdict.code, "BINDING_ABSENT");
    }
    assert.notEqual(classifyCommand(command).decision, "allow");
  });
}

const ORDINARY_READS = [
  "ls -la /tmp",
  "ls -la /tmp 2>/dev/null",
  "ls /a /b 2>&1 | head -20",
  "cat package.json | jq '.scripts | keys'",
  "cat a.log | grep -v '^#' | sort | uniq -c | sort -rn | head",
  "cat f | awk '{print $1}' | sort -u",
  "cat f | awk -F: -v n=2 '$1 == n || NR < 5 {print $2}'",
  "cat f | sed -n '10,20p'",
  "cat f | sed 's/foo/bar/g'",
  "cat f | tr a-z A-Z | cut -d' ' -f1",
  "grep -rn \"a;b > c && d\" src",
  "grep -E \"^foo$\" f",
  "grep 'x$(y)' f",
  "grep -c foo *.ts",
  "echo \"$HOME\" $USER",
  "printf '%s\\n' \"$HOME\"",
  "git status --porcelain",
  "git status --short; git log --oneline -5",
  "git log --oneline -5 && git diff --stat HEAD~1 -- src/*.ts",
  "git show HEAD@{1}:README.md | wc -l",
  "date",
  "date -u +%FT%TZ",
  "date -d '2 days ago' +%F",
  "df -h | grep /dev/ | awk '{print $5}'",
  "systemctl status a-forge --no-pager | head -5",
  "systemctl is-active a-forge || echo down",
  "docker ps --format '{{.Names}}' | sort",
  "curl -s http://127.0.0.1:7071/health | jq .status",
  "curl -s localhost:7071/health",
  "curl -s -o /dev/null -m 5 -w '%{http_code}' https://example.com/x?a=1",
  "curl -s -H 'Accept: application/json' http://127.0.0.1:7071/health",
  "node --version && python3 --version",
];

for (const command of ORDINARY_READS) {
  test(`still a read: ${command}`, () => {
    assert.equal(isReadOnlyCommand(command), true);
    assert.equal(evaluateConstitutionalBind("forge_shell", { command }).blocked, false);
  });
}

test("the whole-line check only narrows: what needed a binding before still does", () => {
  for (const command of ["touch /tmp/x", "npm test", "find . -name x", "sed -n 1p f", "tee f", ""]) {
    assert.equal(isReadOnlyCommand(command), false, command);
  }
});

test("ArifJudge: a SAFE program with writing arguments is not a read", () => {
  for (const command of [
    "find . -delete", "find . -exec rm {} ;", "sed -i s/a/b/ f", "sort f -o f", "env touch x",
    "git branch new", "git tag v1", "git config user.name x", "git stash", "git worktree remove x",
    "hostname other", "/tmp/evil/ls", "ls & touch x", "ls\ntouch x",
  ]) {
    assert.notEqual(classifyCommand(command).decision, "allow", command);
  }
  for (const command of [
    "find . -name '*.ts'", "sed -n '1,5p' f", "git branch --show-current", "git tag -l 'v1*'",
    "git config --get user.name", "git remote -v", "git ls-remote origin main", "env", "/usr/bin/ls",
  ]) {
    assert.equal(classifyCommand(command).decision, "allow", command);
  }
});

test("names inherited from Object are not programs", () => {
  for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
    assert.equal(isReadOnlyCommandLine(name), false);
    assert.equal(isReadOnlyCommandLine(`git ${name}`), false);
  }
});
