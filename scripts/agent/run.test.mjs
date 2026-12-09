import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const canLock = process.platform !== "win32" && spawnSync("bash", ["-c", "command -v lockf || command -v flock"]).status === 0;
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "agent-run-test-")));
test.after(() => rmSync(scratch, { recursive: true, force: true }));

const repo = join(scratch, "repo");
const origin = join(scratch, "origin.git");
const bin = join(scratch, "bin");
const locks = join(scratch, "locks");
const ghLog = join(scratch, "gh.log");
const author = ["-c", "user.name=t", "-c", "user.email=t@t"];
const git = (...args) => execFileSync("git", ["-C", repo, ...author, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

mkdirSync(join(repo, "scripts", "agent"), { recursive: true });
mkdirSync(join(repo, "crates", "ardia-ui", "src"), { recursive: true });
mkdirSync(bin);
mkdirSync(locks);
for (const name of ["run", "locked", "ci-status"]) copyFileSync(join(here, name), join(repo, "scripts", "agent", name));
copyFileSync(join(here, "..", "gpui-checks.sh"), join(repo, "scripts", "gpui-checks.sh"));
mkdirSync(join(repo, "scripts", "lib"), { recursive: true });
copyFileSync(join(here, "..", "lib", "current-copy.sh"), join(repo, "scripts", "lib", "current-copy.sh"));
writeFileSync(join(repo, "Cargo.toml"), "[workspace]\n");
writeFileSync(join(repo, "crates", "ardia-ui", "Cargo.toml"), "[package]\n");
writeFileSync(join(repo, "crates", "ardia-ui", "src", "lib.rs"), "pub fn ui() {}\n");
execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
git("init", "-q", "-b", "main");
git("add", ".");
git("commit", "-q", "-m", "init");
git("remote", "add", "origin", origin);
git("push", "-q", "-u", "origin", "main");
git("switch", "-q", "-c", "topic");

writeFileSync(
  join(bin, "gh"),
  `#!/bin/bash
echo "$*" >> "${ghLog}"
case "$*" in
  "auth status") [ -n "$FAKE_GH_SIGNED_IN" ] ;;
  *dispatches*) echo '{"workflow_run_id": 5150, "html_url": "https://example.invalid/runs/5150"}' ;;
  "api graphql"*) [ -z "$FAKE_GH_NO_CACHE" ] && echo '{"data":{"rateLimit":{"cost":1,"remaining":4999},"recent":{"nodes":[]}}}' || exit 1 ;;
  *"actions/runs?per_page=50") [ -z "$FAKE_GH_NO_CACHE" ] || exit 1; echo '{"workflow_runs":[{"id":5150,"path":".github/workflows/agent-check.yml","event":"workflow_dispatch","head_branch":"main","status":"completed","conclusion":"'"$FAKE_GH_CONCLUSION"'"}]}' ;;
  *"actions/runs/5150 --jq .html_url") echo https://example.invalid/runs/5150 ;;
  *"actions/runs/5150 --jq"*) echo "completed $FAKE_GH_CONCLUSION" ;;
  *"actions/runs/5150/jobs"*) ;;
  *) exit 1 ;;
esac
`,
);
chmodSync(join(bin, "gh"), 0o755);
writeFileSync(join(bin, "pmset"), `#!/bin/sh\necho "Now drawing from '$FAKE_POWER'"\n`);
chmodSync(join(bin, "pmset"), 0o755);

let caches = 0;
function env(extra = {}) {
  const out = { ...process.env, PATH: `${bin}:${process.env.PATH}`, AC_LOCK_ROOT: locks, AC_CARGO_BUILD_SLOTS: "1", AC_CARGO_CHECK_SLOTS: "1", RUSTC_WRAPPER: "", FAKE_POWER: "AC Power", AC_RUN_MIN_FREE_GB: "0", AC_RUN_FIRST_POLL: "0", AC_RUN_POLL: "0", AC_CI_CACHE: join(scratch, `ci-cache-${++caches}`), AC_CI_POLL: "1", AC_CI_IDLE_EXIT: "3", AC_OWNER_MAC_MARKER: join(scratch, "no-owner-mac"), ...extra };
  for (const name of ["AC_LOCKED_HELD", "AC_LOCKED_INNER", "AC_LOCKED_AS", "AC_LOCKED_DEADLINE", "AC_LOCKED_CARGO_SLOT", "AC_LOCKED_STARTED", "AC_LOCKED_QUIET_BUSY", "CI", "GPUI_CHECKS_HERE"]) {
    if (!(name in extra)) delete out[name];
  }
  return out;
}

const runScript = join(repo, "scripts", "agent", "run");

test("a free slot runs the command here with the slot's jobs", { skip: !canLock && "needs lockf or flock" }, () => {
  const result = spawnSync(runScript, ["--wait", "1", "--", "bash", "-c", 'echo "$AC_LOCKED_CARGO_SLOT $CARGO_BUILD_JOBS"; exit 3'], { cwd: repo, env: env(), encoding: "utf8", timeout: 30_000 });
  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stdout, /^cargo-build-1 [0-9]+$/m);
});

test("on battery the command goes to CI: a snapshot of the working tree is pushed, dispatched, recorded and cleaned up", { skip: !canLock && "needs lockf or flock" }, () => {
  writeFileSync(join(repo, "crates", "ardia-ui", "src", "lib.rs"), "pub fn ui() {}\npub fn edited() {}\n");
  writeFileSync(join(repo, ".env"), "TOKEN=x\n");
  writeFileSync(join(repo, "notes.txt"), "a new file\n");
  writeFileSync(join(repo, "big.bin"), Buffer.alloc(5 * 1024 * 1024 + 1));
  symlinkSync("/dev/zero", join(repo, "endless"));
  symlinkSync("big.bin", join(repo, "to-big"));
  const head = git("rev-parse", "HEAD");
  const result = spawnSync(runScript, ["--as", "tester", "--", "scripts/gpui-checks.sh", "--touched", "fmt", "clippy", "test"], {
    cwd: repo,
    env: env({ FAKE_POWER: "Battery Power", FAKE_GH_SIGNED_IN: "1", FAKE_GH_CONCLUSION: "success" }),
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /on battery; sending it to CI/);
  assert.match(result.stderr, /left out of the snapshot: \.env/);
  const dispatch = readFileSync(ghLog, "utf8").split("\n").find((line) => line.includes("dispatches"));
  assert.match(dispatch, /-f ref=main/);
  assert.match(dispatch, /inputs\[command\]=scripts\/gpui-checks\.sh --crates ardia-ui fmt clippy test/);
  const sha = dispatch.match(/inputs\[sha\]=([0-9a-f]{40})/)[1];
  assert.notEqual(sha, head, "the uncommitted edit is in the snapshot");
  assert.match(execFileSync("git", ["-C", repo, "show", `${sha}:crates/ardia-ui/src/lib.rs`], { encoding: "utf8" }), /edited/);
  assert.throws(() => execFileSync("git", ["-C", repo, "cat-file", "-e", `${sha}:.env`], { stdio: "ignore" }));
  assert.equal(execFileSync("git", ["-C", repo, "show", `${sha}:notes.txt`], { encoding: "utf8" }), "a new file\n");
  assert.match(result.stderr, /big\.bin \(over 5 MB\)/);
  assert.throws(() => execFileSync("git", ["-C", repo, "cat-file", "-e", `${sha}:big.bin`], { stdio: "ignore" }));
  assert.equal(execFileSync("git", ["-C", repo, "show", `${sha}:endless`], { encoding: "utf8" }), "/dev/zero");
  assert.equal(execFileSync("git", ["-C", repo, "show", `${sha}:to-big`], { encoding: "utf8" }), "big.bin");
  assert.equal(git("rev-parse", "HEAD"), head, "HEAD and the index are untouched");
  assert.equal(execFileSync("git", ["-C", origin, "branch", "--list", "agent-check/*"], { encoding: "utf8" }).trim(), "", "the scratch branch is deleted");
  const record = readFileSync(join(git("rev-parse", "--path-format=absolute", "--git-dir"), "gpui-checks-ci"), "utf8");
  assert.match(record, new RegExp(`^run 5150 base ${git("merge-base", "origin/main", "HEAD")}$`, "m"));
  assert.doesNotMatch(readFileSync(ghLog, "utf8"), /actions\/runs\/5150 --jq \.status/, "the wait read the shared CI status cache, not GitHub");
});

test("a failed CI run fails the command", { skip: !canLock && "needs lockf or flock" }, () => {
  const result = spawnSync(runScript, ["--ci", "--", "true"], { cwd: repo, env: env({ FAKE_GH_SIGNED_IN: "1", FAKE_GH_CONCLUSION: "failure" }), encoding: "utf8", timeout: 60_000 });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /CI run failed \(failure\)/);
});

test("when the shared CI status cache can't answer, the wait asks GitHub itself", { skip: !canLock && "needs lockf or flock" }, () => {
  const before = readFileSync(ghLog, "utf8").length;
  const result = spawnSync(runScript, ["--ci", "--", "true"], { cwd: repo, env: env({ FAKE_GH_SIGNED_IN: "1", FAKE_GH_CONCLUSION: "success", FAKE_GH_NO_CACHE: "1", AC_CI_CACHE: join(scratch, "ci-cache-down") }), encoding: "utf8", timeout: 60_000 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(readFileSync(ghLog, "utf8").slice(before), /actions\/runs\/5150 --jq \.status/);
});

test("with every slot busy and no gh sign-in it waits for a slot here instead", { skip: !canLock && "needs lockf or flock" }, async () => {
  const gate = join(scratch, "gate");
  const ready = join(scratch, "ready");
  const holder = spawn(join(repo, "scripts", "agent", "locked"), ["cargo", "--wait", "10", "--", "bash", "-c", `touch "${ready}"; sleep 3`], { env: env(), stdio: "ignore" });
  const exited = new Promise((resolve) => holder.once("exit", resolve));
  const deadline = Date.now() + 10_000;
  while (!existsSync(ready) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  assert.equal(existsSync(ready), true);
  const result = spawnSync(runScript, ["--wait", "1", "--", "echo", "RAN"], { cwd: repo, env: env(), encoding: "utf8", timeout: 60_000 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /gh isn't signed in here, so CI can't take it; waiting for a slot here instead/);
  assert.match(result.stdout, /RAN/);
  await exited;
  void gate;
});

function runWithPushWrapper(failCount, errorText) {
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const wrapBin = mkdtempSync(join(scratch, "git-wrap-"));
  const pushLog = join(wrapBin, "pushes.log");
  writeFileSync(
    join(wrapBin, "git"),
    `#!/bin/bash
if [ "$1" = "push" ] && [[ " $* " != *" --delete "* ]]; then
  echo "$*" >> "${pushLog}"
  n=$(wc -l < "${pushLog}" | tr -d ' ')
  if [ "$n" -le "${failCount}" ]; then
    echo "${errorText}" >&2
    exit 1
  fi
fi
exec "${realGit}" "$@"
`,
  );
  chmodSync(join(wrapBin, "git"), 0o755);
  const ghBefore = existsSync(ghLog) ? readFileSync(ghLog, "utf8").length : 0;
  const result = spawnSync(runScript, ["--ci", "--", "true"], {
    cwd: repo,
    env: env({
      PATH: `${wrapBin}:${bin}:${process.env.PATH}`,
      FAKE_GH_SIGNED_IN: "1",
      FAKE_GH_CONCLUSION: "success",
    }),
    encoding: "utf8",
    timeout: 60_000,
  });
  const pushes = existsSync(pushLog) ? readFileSync(pushLog, "utf8").trim().split("\n").filter(Boolean).length : 0;
  const dispatched = (existsSync(ghLog) ? readFileSync(ghLog, "utf8").slice(ghBefore) : "").includes("dispatches");
  return { result, pushes, dispatched };
}

test("agent-check push succeeds on the first try, retries once on a failure, and reports git's error after two failures", { skip: !canLock && "needs lockf or flock" }, () => {
  const firstTry = runWithPushWrapper(0, "fatal: unused");
  assert.equal(firstTry.result.status, 0, firstTry.result.stderr);
  assert.equal(firstTry.pushes, 1);
  assert.equal(firstTry.dispatched, true);

  const retrySuccess = runWithPushWrapper(1, "fatal: transient network hiccup");
  assert.equal(retrySuccess.result.status, 0, retrySuccess.result.stderr);
  assert.equal(retrySuccess.pushes, 2);
  assert.equal(retrySuccess.dispatched, true);

  const twoFailures = runWithPushWrapper(2, "fatal: remote hung up unexpectedly");
  assert.equal(twoFailures.result.status, 75, twoFailures.result.stderr);
  assert.equal(twoFailures.pushes, 2);
  assert.equal(twoFailures.dispatched, false);
  assert.match(twoFailures.result.stderr, /after two tries.*fatal: remote hung up unexpectedly/);
});

test("empty, multiline, whitespace, or flag-like --crates values are rejected by both gpui-checks.sh and agent/run", { skip: !canLock && "needs lockf or flock" }, () => {
  writeFileSync(join(repo, "crates", "ardia-ui", "src", "lib.rs"), "pub fn ui() {}\npub fn guard_check() {}\n");
  for (const args of [
    ["--crates", "", "clippy", "test"],
    ["--crates=", "clippy", "test"],
    ["--crates", " , ", "clippy", "test"],
    ["--crates", "none\nardia-app", "clippy", "test"],
    ["--crates=none\nardia-app", "clippy", "test"],
    ["--crates", "ardia-ui\r", "clippy", "test"],
    ["--crates", "no ne", "clippy", "test"],
    ["--crates", "none,ardia-ui", "clippy", "test"],
    ["--crates", "ardia-ui,", "clippy", "test"],
    ["--crates", "--bogus", "fmt", "clippy", "test"],
    ["--crates=--bogus", "fmt", "clippy", "test"],
  ]) {
    const direct = spawnSync(join(repo, "scripts", "gpui-checks.sh"), args, {
      cwd: repo,
      env: env({ GPUI_CHECKS_HERE: "1" }),
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(direct.status, 64, `${JSON.stringify(args)}: ${direct.stderr}`);
    assert.match(direct.stderr, /gpui-checks: (--crates|invalid crate name)/, JSON.stringify(args));

    const ghBefore = existsSync(ghLog) ? readFileSync(ghLog, "utf8").length : 0;
    const viaRun = spawnSync(runScript, ["--ci", "--", "scripts/gpui-checks.sh", ...args], {
      cwd: repo,
      env: env({ FAKE_GH_SIGNED_IN: "1", FAKE_GH_CONCLUSION: "success" }),
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(viaRun.status, 64, `${JSON.stringify(args)}: ${viaRun.stderr}`);
    assert.match(viaRun.stderr, /--crates has an invalid crate list/, JSON.stringify(args));
    assert.equal((existsSync(ghLog) ? readFileSync(ghLog, "utf8").slice(ghBefore) : "").includes("dispatches"), false);
  }
});

test("--touched CI fallback fails loudly on invalid --print-touched output or failing git status", { skip: !canLock && "needs lockf or flock" }, () => {
  writeFileSync(join(repo, "crates", "ardia-ui", "src", "lib.rs"), "pub fn ui() {}\npub fn touched_guard() {}\n");
  const realChecks = readFileSync(join(repo, "scripts", "gpui-checks.sh"));
  try {
    for (const [label, body, expected] of [
      ["exits non-zero", "#!/bin/bash\nexit 65\n", /couldn't resolve --touched crates/],
      ["prints empty", "#!/bin/bash\nexit 0\n", /invalid crate list: ''/],
      ["prints multiline none+crate", "#!/bin/bash\nprintf 'none\\nardia-app\\n'\n", /invalid crate list:/],
      ["prints trailing blank line", "#!/bin/bash\nprintf 'none\\n\\n'\n", /invalid crate list:/],
      ["prints whitespace split no ne", "#!/bin/bash\nprintf 'no ne\\n'\n", /invalid crate list: 'no ne'/],
      ["prints flag token", "#!/bin/bash\nprintf -- '--bogus\\n'\n", /invalid crate list: '--bogus'/],
      ["prints none with dirty crates", "#!/bin/bash\necho none\n", /returned 'none' while crates\/ has local changes/],
    ]) {
      writeFileSync(join(repo, "scripts", "gpui-checks.sh"), body);
      chmodSync(join(repo, "scripts", "gpui-checks.sh"), 0o755);
      const ghBefore = existsSync(ghLog) ? readFileSync(ghLog, "utf8").length : 0;
      const result = spawnSync(runScript, ["--ci", "--", "scripts/gpui-checks.sh", "--touched", "fmt", "clippy", "test"], {
        cwd: repo,
        env: env({ FAKE_GH_SIGNED_IN: "1", FAKE_GH_CONCLUSION: "success" }),
        encoding: "utf8",
        timeout: 30_000,
      });
      assert.equal(result.status, 1, `${label}: ${result.stderr}`);
      assert.match(result.stderr, expected, label);
      assert.equal((existsSync(ghLog) ? readFileSync(ghLog, "utf8").slice(ghBefore) : "").includes("dispatches"), false, `${label} must not dispatch CI`);
    }

    writeFileSync(join(repo, "scripts", "gpui-checks.sh"), "#!/bin/bash\necho none\n");
    chmodSync(join(repo, "scripts", "gpui-checks.sh"), 0o755);
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const wrapBin = mkdtempSync(join(scratch, "git-status-fail-"));
    writeFileSync(
      join(wrapBin, "git"),
      `#!/bin/bash
if [[ " $* " == *" status --porcelain -- crates"* ]]; then
  echo "fatal: simulated git status failure" >&2
  exit 128
fi
exec "${realGit}" "$@"
`,
    );
    chmodSync(join(wrapBin, "git"), 0o755);
    const ghBefore = existsSync(ghLog) ? readFileSync(ghLog, "utf8").length : 0;
    const statusFail = spawnSync(runScript, ["--ci", "--", "scripts/gpui-checks.sh", "--touched", "fmt", "clippy", "test"], {
      cwd: repo,
      env: env({ PATH: `${wrapBin}:${bin}:${process.env.PATH}`, FAKE_GH_SIGNED_IN: "1", FAKE_GH_CONCLUSION: "success" }),
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(statusFail.status, 1, statusFail.stderr);
    assert.match(statusFail.stderr, /couldn't check crates\/ status to verify --touched result 'none'/);
    assert.equal((existsSync(ghLog) ? readFileSync(ghLog, "utf8").slice(ghBefore) : "").includes("dispatches"), false);
  } finally {
    writeFileSync(join(repo, "scripts", "gpui-checks.sh"), realChecks);
    chmodSync(join(repo, "scripts", "gpui-checks.sh"), 0o755);
  }
});

function ciDispatch(args, extraEnv = {}) {
  const ghBefore = existsSync(ghLog) ? readFileSync(ghLog, "utf8").length : 0;
  const result = spawnSync(runScript, args, { cwd: repo, env: env({ FAKE_GH_SIGNED_IN: "1", FAKE_GH_CONCLUSION: "success", ...extraEnv }), encoding: "utf8", timeout: 60_000 });
  const dispatch = (existsSync(ghLog) ? readFileSync(ghLog, "utf8").slice(ghBefore) : "").split("\n").find((line) => line.includes("dispatches"));
  return { result, dispatch };
}

for (const runner of ["windows", "windows-arm"]) {
  test(`--runner ${runner} goes to CI even with a free slot here, and dispatches that runner`, () => {
    const { result, dispatch } = ciDispatch(["--runner", runner, "--", "bash", "-c", "echo RAN_HERE"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, new RegExp(`--runner ${runner}; sending it to CI`));
    assert.doesNotMatch(result.stdout, /RAN_HERE/, "a Mac slot never runs a Windows command");
    assert.ok(dispatch, "the Agent check workflow is dispatched");
    assert.match(dispatch, new RegExp(`inputs\\[runner\\]=${runner} `));
    assert.match(dispatch, /-f ref=main/);
  });

  test(`--runner ${runner} with --ci dispatches that runner`, () => {
    const { result, dispatch } = ciDispatch(["--ci", "--runner", runner, "--", "true"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(dispatch, new RegExp(`inputs\\[runner\\]=${runner} `));
  });

  test(`--runner ${runner} refuses --local, which can't run Windows here`, () => {
    const { result, dispatch } = ciDispatch(["--local", "--runner", runner, "--", "echo", "RAN_HERE"]);
    assert.equal(result.status, 64, result.stderr);
    assert.match(result.stderr, new RegExp(`--runner ${runner} runs only on CI, so it can't take --local`));
    assert.doesNotMatch(result.stdout, /RAN_HERE/);
    assert.equal(dispatch, undefined);
  });

  test(`--runner ${runner} without a gh sign-in stops with 75 instead of running on this Mac`, () => {
    const { result, dispatch } = ciDispatch(["--wait", "1", "--runner", runner, "--", "echo", "RAN_HERE"], { FAKE_GH_SIGNED_IN: "" });
    assert.equal(result.status, 75, result.stderr);
    assert.match(result.stderr, /gh isn't signed in here, so CI can't take it/);
    assert.doesNotMatch(result.stdout, /RAN_HERE/);
    assert.equal(dispatch, undefined);
  });
}

test("a passing Windows gpui-checks run isn't recorded for the push guard; a macos one still is", () => {
  const record = join(git("rev-parse", "--path-format=absolute", "--git-dir"), "gpui-checks-ci");
  const recorded = () => (existsSync(record) ? readFileSync(record, "utf8") : "");
  for (const runner of ["windows", "windows-arm"]) {
    const before = recorded();
    const { result, dispatch } = ciDispatch(["--runner", runner, "--", "scripts/gpui-checks.sh", "--crates", "ardia-ui", "fmt", "clippy"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(dispatch, new RegExp(`inputs\\[runner\\]=${runner} `));
    assert.match(result.stderr, new RegExp(`a --runner ${runner} run isn't recorded for the push guard`));
    assert.equal(recorded(), before, `${runner} adds nothing to gpui-checks-ci`);
  }
  const before = recorded();
  const mac = ciDispatch(["--ci", "--", "scripts/gpui-checks.sh", "--crates", "ardia-ui", "fmt", "clippy"]);
  assert.equal(mac.result.status, 0, mac.result.stderr);
  assert.match(recorded().slice(before.length), /^run 5150/m);
});

test("--runner keeps macos as the default and ubuntu as a choice", () => {
  const byDefault = ciDispatch(["--ci", "--", "true"]);
  assert.equal(byDefault.result.status, 0, byDefault.result.stderr);
  assert.match(byDefault.dispatch, /inputs\[runner\]=macos /);
  const ubuntu = ciDispatch(["--ci", "--runner", "ubuntu", "--", "true"]);
  assert.equal(ubuntu.result.status, 0, ubuntu.result.stderr);
  assert.match(ubuntu.dispatch, /inputs\[runner\]=ubuntu /);
});

test("an unknown --runner is refused before anything is pushed or dispatched", () => {
  for (const runner of ["win", "windows-x64", "Windows", "windows-latest", "windows-11-arm", ""]) {
    const { result, dispatch } = ciDispatch(["--ci", "--runner", runner, "--", "true"]);
    assert.equal(result.status, 64, `${JSON.stringify(runner)}: ${result.stderr}`);
    assert.match(result.stderr, /--runner is macos, ubuntu, windows or windows-arm/, JSON.stringify(runner));
    assert.equal(dispatch, undefined, JSON.stringify(runner));
  }
});

test("--help names every runner", () => {
  const result = spawnSync(runScript, ["--help"], { cwd: repo, env: env(), encoding: "utf8", timeout: 10_000 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--runner macos\|ubuntu\|windows\|windows-arm/);
  assert.match(result.stdout, /windows-latest \(x64\) or windows-11-arm \(Arm64\)/);
  assert.match(result.stdout, /--artifact target\/captures -- bash -c/);
  assert.match(result.stdout, /GPUI_ATTACHED_CAPTURE_DIR="\$\(cygpath -w "\$PWD\/target\/captures"\)" scripts\/gpui-checks\.sh attached/);
});

const workflowText = readFileSync(join(here, "..", "..", ".github", "workflows", "agent-check.yml"), "utf8");
const workflowSteps = workflowText.split(/\n(?=      - )/);
const stepWith = (pattern) => {
  const found = workflowSteps.filter((step) => pattern.test(step));
  assert.equal(found.length, 1, `exactly one Agent check step matches ${pattern}`);
  return found[0];
};

test("the Agent check workflow offers exactly the runners scripts/agent/run accepts", () => {
  const options = workflowText.match(/^        options: \[([^\]]*)\]$/m)[1].split(",").map((name) => name.trim());
  const accepted = readFileSync(runScript, "utf8").match(/^  \*\) say "--runner is ([^"]+)"/m)[1].replace(" or ", ", ").split(", ");
  assert.deepEqual(options.toSorted(), accepted.toSorted());
  assert.deepEqual(options, ["macos", "ubuntu", "windows", "windows-arm"]);
});

test("the Agent check workflow maps windows to windows-latest and windows-arm to windows-11-arm", () => {
  const runsOn = workflowText.match(/^  run:\n(?:.*\n)*?    runs-on: (.+)$/m)[1];
  const pick = (runner) => {
    for (const [, name, label] of runsOn.matchAll(/inputs\.runner == '([a-z-]+)' && '([^']+)'/g)) if (name === runner) return label;
    return runsOn.match(/\|\| '([^']+)' \}\}$/)[1];
  };
  assert.equal(pick("windows"), "windows-latest");
  assert.equal(pick("windows-arm"), "windows-11-arm");
  assert.equal(pick("ubuntu"), "blacksmith-8vcpu-ubuntu-2404");
  assert.equal(pick("macos"), "blacksmith-12vcpu-macos-27");
});

test("on Windows the Agent check workflow checks out committed line endings and runs everything under Git Bash", () => {
  assert.match(workflowText, /    defaults:\n      run:\n        shell: bash\n/);
  const lineEndings = stepWith(/core\.autocrlf false/);
  assert.match(lineEndings, /if: runner\.os == 'Windows'/);
  assert.ok(workflowText.indexOf(lineEndings) < workflowText.indexOf("ref: ${{ inputs.sha }}"), "autocrlf is off before the checkout");
  assert.match(stepWith(/^      - name: Run\n/), /exec bash -c "\$AGENT_COMMAND"/);
});

test("on Windows the Agent check workflow uses the MSVC toolchain, lld-link, and gpui.yml's Windows profile", () => {
  const toolchain = stepWith(/^      - name: Toolchain\n/);
  const hosts = workflowText.match(/^      AGENT_RUST_HOST: (.+)$/m)[1];
  assert.match(hosts, /inputs\.runner == 'windows' && 'x86_64-pc-windows-msvc'/);
  assert.match(hosts, /inputs\.runner == 'windows-arm' && 'aarch64-pc-windows-msvc'/);
  assert.match(hosts, /\|\| '' \}\}$/, "macOS and Ubuntu keep rustup's own host");
  assert.match(toolchain, /rustup set default-host "\$AGENT_RUST_HOST"/);
  assert.ok(toolchain.indexOf("rustup set default-host") < toolchain.indexOf("rustup toolchain install"), "the host is pinned before the toolchain installs");
  assert.match(toolchain, /static\.rust-lang\.org\/rustup\/dist\/\$AGENT_RUST_HOST\/rustup-init\.exe/, "a missing rustup is installed for the runner's own MSVC host, never sh.rustup.rs's windows-gnu guess");
  assert.match(toolchain, /--default-host "\$AGENT_RUST_HOST"/);
  assert.match(toolchain, /\[ "\$host" = "\$AGENT_RUST_HOST" \]/);
  assert.match(toolchain, /CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER=lld-link/);
  assert.match(toolchain, /CARGO_TARGET_AARCH64_PC_WINDOWS_MSVC_LINKER=lld-link/);
  const gpui = readFileSync(join(here, "..", "..", ".github", "workflows", "gpui.yml"), "utf8");
  const windowsJob = gpui.match(/^  windows:\n(?:(?!^  [a-z-]+:\n).*\n)*/m)[0];
  for (const name of ["CARGO_PROFILE_DEV_DEBUG", "CARGO_PROFILE_TEST_DEBUG", "CARGO_PROFILE_TEST_OPT_LEVEL"]) {
    const value = windowsJob.match(new RegExp(`${name}: "([^"]*)"`))[1];
    assert.match(toolchain, new RegExp(`echo "${name}=${value}"`), `${name} matches gpui.yml's Windows job, so its cache is reused`);
  }
  assert.match(stepWith(/Add-MpPreference/), /if: runner\.os == 'Windows'/);
});

test("windows restores gpui.yml's Windows Cargo cache read-only, with the same paths and key prefix", () => {
  const gpui = readFileSync(join(here, "..", "..", ".github", "workflows", "gpui.yml"), "utf8");
  const windowsJob = gpui.match(/^  windows:\n(?:(?!^  [a-z-]+:\n).*\n)*/m)[0];
  const prefix = windowsJob.match(/cache_prefix: (\S+)/)[1];
  assert.equal(windowsJob.includes("cache_path:"), false, "gpui.yml's Windows job saves rust-env's default paths");
  const rustEnv = readFileSync(join(here, "..", "..", ".github", "actions", "rust-env", "action.yml"), "utf8");
  const defaultPaths = rustEnv.match(/  cache_path:\n    default: \|\n((?:      .+\n)+)/)[1].split("\n").map((line) => line.trim()).filter(Boolean);
  const keyStep = stepWith(/id: windows-cache\n/);
  assert.match(keyStep, /if: inputs\.runner == 'windows'\n/);
  assert.match(keyStep, new RegExp(`prefix=${prefix}-rust-\\$\\{channel:-default\\}-main"`));
  const restore = stepWith(/steps\.windows-cache\.outputs\.prefix/);
  assert.match(restore, /uses: actions\/cache\/restore@/);
  assert.match(restore, /if: inputs\.runner == 'windows'\n/);
  const paths = restore.match(/path: \|\n((?:            .+\n)+)/)[1].split("\n").map((line) => line.trim()).filter(Boolean);
  assert.deepEqual(paths, defaultPaths);
  assert.match(restore, /restore-keys: \|\n\s+\$\{\{ steps\.windows-cache\.outputs\.prefix \}\}-\$\{\{ hashFiles\('rust-toolchain\.toml', 'Cargo\.lock'\) \}\}-\n\s+\$\{\{ steps\.windows-cache\.outputs\.prefix \}\}-$/);
  assert.doesNotMatch(workflowText, /actions\/cache\/save@|rust-cache-save/, "the Agent check workflow never writes a cache");
  assert.match(stepWith(/gpui-linux-v2/), /if: runner\.os != 'Windows'/, "the macOS and Linux cache restore stays off Windows");
  assert.match(stepWith(/xcode-cache-build\.sh/), /if: runner\.os == 'macOS'/);
});

test("on Windows the Agent check workflow restores source times with python and packs artifacts to a POSIX path", () => {
  assert.match(stepWith(/actions\/setup-python@/), /if: runner\.os == 'Windows'/);
  assert.match(stepWith(/gpui-cache-times\.py restore/), /if \[ "\$RUNNER_OS" = Windows \]; then python_cmd=python; fi/);
  const pack = stepWith(/^      - name: Pack the artifact\n/);
  assert.match(pack, /packed="\$\(cygpath -u "\$RUNNER_TEMP"\)\/artifact\.tgz"/);
  assert.doesNotMatch(pack, /tar -czf "\$RUNNER_TEMP/, "GNU tar reads D:\\a\\_temp as a remote host");
});
