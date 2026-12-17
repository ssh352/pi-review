import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { DIFF_PAGE_SIZE, diffPage, finderBudget, reviewDiff, reviewHost, reviewTarget } from "../src/diff.js";

const exec = promisify(execFile);

test("Pi clipboard paths can accompany the default diff without reinterpreting ordinary image targets", async () => {
  const name = "pi-clipboard-ab123456-0000-4aaa-b000-123456789abc.png";
  const image = join(tmpdir(), name);
  assert.deepEqual(await reviewTarget(process.cwd(), image), {
    target: "", attachments: [{ mention: image, args: { path: image } }],
  });
  for (const target of [name, join(tmpdir(), "ordinary.png"), "src/shot.png"]) {
    assert.deepEqual(await reviewTarget(process.cwd(), target), { target, attachments: [] });
  }
});

test("a named untracked file reaches the patch without changing the index", async t => {
  const dir = await mkdtemp(join(tmpdir(), "review-untracked-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args) => exec("git", args, { cwd: dir });
  await git("init", "-b", "main");
  const name = "new [a] @notes";
  await writeFile(join(dir, name), "first line\n");
  await writeFile(join(dir, "unrelated"), "unrelated content\n");
  assert.deepEqual(await reviewTarget(dir, name), { target: name, attachments: [] });
  for (const head of [false, true]) {
    if (head) await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "base");
    const { patch } = await reviewDiff(dir, name);
    assert.match(patch, /new file mode/);
    assert.match(patch, /\+first line/);
    assert.doesNotMatch(patch, /unrelated/);
    assert.equal((await git("ls-files")).stdout, "");
    assert.equal((await reviewDiff(dir)).patch, "");
  }
});

test("a named directory includes tracked and untracked children while respecting ignore rules", async t => {
  const dir = await mkdtemp(join(tmpdir(), "review-directory-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args) => exec("git", args, { cwd: dir });
  await git("init", "-b", "main");
  await mkdir(join(dir, "code"));
  await writeFile(join(dir, ".gitignore"), "*.log\n");
  await writeFile(join(dir, "code/old.txt"), "baseline\n");
  await git("add", ".");
  await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "base");
  await writeFile(join(dir, "code/old.txt"), "tracked change\n");
  await writeFile(join(dir, "code/new file.txt"), "new child\n");
  await writeFile(join(dir, "code/secret.log"), "ignored child\n");
  await git("init", "code/separate");
  await writeFile(join(dir, "code/separate/app.txt"), "separate checkout\n");
  const { patch } = await reviewDiff(dir, "code");
  assert.match(patch, /\+tracked change/);
  assert.match(patch, /\+new child/);
  assert.doesNotMatch(patch, /ignored child|separate checkout/);
  assert.doesNotMatch((await git("ls-files")).stdout, /new file/);
});

test("explicit staged review reads the index when the working copy matches HEAD", async t => {
  const dir = await mkdtemp(join(tmpdir(), "review-index-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args) => exec("git", args, { cwd: dir });
  await git("init", "-b", "main");
  await writeFile(join(dir, "code.txt"), "baseline\n");
  await git("add", "code.txt");
  await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "base");
  await writeFile(join(dir, "code.txt"), "indexed change\n");
  await git("add", "code.txt");
  await writeFile(join(dir, "code.txt"), "baseline\n");
  assert.equal((await reviewDiff(dir, "code.txt")).patch, "");
  assert.match((await reviewDiff(dir, "staged changes to code.txt")).patch, /\+indexed change/);
  assert.match((await reviewDiff(dir, "", undefined, { staged: true })).patch, /\+indexed change/);
  await writeFile(join(dir, "a b.js"), "staged file\n");
  await git("add", "a b.js");
  await writeFile(join(dir, "a b.js"), "unstaged edit\n");
  for (const prefix of ["--staged", "--cached", "staged changes to"]) {
    const result = await reviewDiff(dir, prefix + " `a b.js`");
    assert.equal(result.target, "a b.js");
    assert.match(result.patch, /\+staged file/);
    assert.doesNotMatch(result.patch, /indexed change|unstaged edit/);
    await assert.rejects(reviewDiff(dir, prefix + " ``"), /Empty backtick-quoted staged path/);
  }
  assert.match((await reviewDiff(dir, "--staged")).patch, /indexed change/);
  assert.deepEqual(await reviewDiff(dir, "main", undefined, { allowUnresolved: true }), { target: "main", branch: "main" });
});

test("an implicit comparison without a merge base still reviews working changes", async t => {
  const dir = await mkdtemp(join(tmpdir(), "review-base-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args) => exec("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgsign=false", ...args], { cwd: dir });
  await git("init", "-b", "main");
  await git("commit", "--allow-empty", "-m", "main");
  await git("switch", "--orphan", "topic");
  await writeFile(join(dir, "check.py"), "old\n");
  await git("add", "check.py");
  await git("commit", "-m", "independent root");
  await assert.rejects(reviewDiff(dir, "check.py"), /No merge base/);
  await writeFile(join(dir, "check.py"), "changed\n");
  const { patch } = await reviewDiff(dir, "check.py");
  assert.match(patch, /No merge base/);
  assert.match(patch, /\+changed/);
  await assert.rejects(reviewDiff(dir, "main...HEAD"), /no merge base/i);
});

test("path-targeted reviews include staged and committed deletions", async t => {
  const dir = await mkdtemp(join(tmpdir(), "review-deletion-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args) => exec("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgsign=false", ...args], { cwd: dir });
  await git("init", "-b", "main");
  await mkdir(join(dir, "removed"));
  for (const name of ["removed/a[1].txt", "removed/a1.txt", "keep.txt"]) await writeFile(join(dir, name), "original\n");
  await git("add", ".");
  await git("commit", "-m", "baseline");
  await git("switch", "-c", "topic");
  await git("rm", "-r", "removed");
  await writeFile(join(dir, "keep.txt"), "unrelated\n");
  for (const state of ["staged", "committed"]) {
    if (state === "committed") await git("commit", "-m", "remove directory");
    const file = await reviewDiff(dir, "removed/a[1].txt");
    assert.match(file.patch, /deleted file mode/);
    assert.doesNotMatch(file.patch, /a1\.txt|keep\.txt/);
    const directory = await reviewDiff(dir, "removed");
    assert.equal(directory.patch.match(/deleted file mode/g).length, 2);
    assert.doesNotMatch(directory.patch, /keep\.txt/);
  }
  assert.match((await reviewDiff(dir, "main...HEAD")).patch, /deleted file mode/);
  // Both branches deleted this file. It still appears in main...HEAD.
  await git("switch", "main");
  await git("rm", "-r", "removed");
  await git("commit", "-m", "independent deletion on main");
  await git("switch", "topic");
  assert.match((await reviewDiff(dir, "removed/a[1].txt")).patch, /deleted file mode/);
  await assert.rejects(reviewDiff(dir, "never-existed.txt"), /Unknown branch, revision, or path/);
});

test("forks prefer literal filenames and can defer unresolved text to the reviewer", async t => {
  const dir = await mkdtemp(join(tmpdir(), "review-target-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args) => exec("git", args, { cwd: dir });
  await git("init", "-b", "main");
  for (const name of ["@a.py", "a.py b.py", "clean"]) await writeFile(join(dir, name), "old\n");
  await git("add", ".");
  await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "base");
  const forkDiff = name => reviewDiff(dir, name, undefined, { allowUnresolved: true });
  for (const name of ["@a.py", "a.py b.py"]) {
    await writeFile(join(dir, name), "literal\n");
    assert.match((await forkDiff(name)).patch, /\+literal/);
  }
  assert.equal((await forkDiff("clean")).patch, "");
  assert.deepEqual(await forkDiff("@missing"), { target: "@missing" });
  const manyPaths = Array.from({ length: 36 }, (_, i) => "file_" + i + ".py").join(" ");
  assert.deepEqual(await forkDiff(manyPaths), { target: manyPaths });
  await assert.rejects(reviewDiff(dir, "@missing"), /Unknown branch, revision, or path/);
});

test("diff continuations cover the patch once and reject a changed diff", () => {
  const firstPage = "x".repeat(DIFF_PAGE_SIZE);
  const secondPage = "y".repeat(DIFF_PAGE_SIZE);
  const patch = firstPage + secondPage + "end";
  const first = diffPage(patch);
  assert.ok(first.content[0].text.endsWith("\n\n" + firstPage));
  const second = diffPage(patch, first.details.next);
  assert.ok(second.content[0].text.endsWith("\n\n" + secondPage));
  const last = diffPage(patch, second.details.next);
  assert.equal(last.content[0].text, "end");
  assert.equal(last.details.next, undefined);
  assert.throws(() => diffPage("changed" + patch, first.details.next), /changed/);
  assert.throws(() => diffPage(patch, first.details.next.replace(/:\d+$/, ":1")), /offset/);
  assert.equal(diffPage("").details.emptyDiff, true);
});

test("PR and MR references resolve against their explicit URL or the checkout remote", async t => {
  const dir = await mkdtemp(join(tmpdir(), "review-host-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args) => exec("git", args, { cwd: dir });
  assert.equal(await reviewHost(dir, "42"), "GitHub");
  await git("init");
  await git("remote", "add", "upstream", "ssh://git@altssh.gitlab.com:443/group/repo.git");
  assert.equal(await reviewHost(dir, "42"), "GitLab");
  await git("remote", "add", "origin", "https://github.com/org/repo.git");
  assert.equal(await reviewHost(dir, "42"), "GitHub");
  assert.equal(await reviewHost(dir, "!42"), "GitLab");
  assert.equal(await reviewHost(dir, "https://gitlab.com/group/sub/repo/-/merge_requests/42"), "GitLab");
  await git("remote", "set-url", "origin", "https://gitlab.com/group/repo.git");
  assert.equal(await reviewHost(dir, "42"), "GitLab");
  assert.equal(await reviewHost(dir, "https://github.com/org/repo/pull/42"), "GitHub");
  assert.equal(await reviewHost(dir, "https://github.com/org/repo/pull/42?tab=files#discussion_r1"), "GitHub");
  assert.equal(await reviewHost(dir, "https://github.com/org/repo/issues/42#comment"), undefined);
  assert.equal(await reviewHost(dir, "some-file"), undefined);
});

// ai() emits one of two sentences; the count is max(2, min(8, ceil(lines / 150))).
test("the finder budget hint is upstream's two sentences with the clamped count", async t => {
  const dir = await mkdtemp(join(tmpdir(), "review-budget-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args) => exec("git", args, { cwd: dir });
  await git("init", "-b", "main");
  await git("config", "user.email", "test@example.com");
  await git("config", "user.name", "Test");
  await writeFile(join(dir, "big.txt"), "seed\n");
  await git("add", "-A");
  await git("commit", "-m", "seed");
  await git("checkout", "-b", "feature");
  await writeFile(join(dir, "big.txt"), "line\n".repeat(900));
  await git("add", "-A");
  await git("commit", "-m", "grow");
  await git("branch", "--set-upstream-to=main");

  // 900 added + 1 deleted = 901 changed lines -> ceil(901 / 150) = 7 finders.
  assert.equal(
    await finderBudget(dir, "main...HEAD"),
    "This diff is about 901 lines. Spawn about 7 finder subagents (min 2, max 8) — scale your investigation depth to the diff size rather than using a fixed large fleet.\n\n",
  );
  assert.equal(
    await finderBudget(dir, ""),
    "The committed diff (@{upstream}...HEAD) is about 901 lines. Uncommitted changes aren't counted here, so treat this as a floor — start with about 7 finder subagents (min 2, max 8) and scale up if Phase 0 finds additional working-tree scope.\n\n",
  );

  // A target that is not a range, an empty diff, and a missing repository all
  // mean "no hint" rather than a thrown error.
  assert.equal(await finderBudget(dir, "src/app.js"), "");
  assert.equal(await finderBudget(dir, "HEAD...HEAD"), "");
  assert.equal(await finderBudget(join(dir, "missing"), ""), "");
});

test("a branch without an upstream falls back to main and keeps both segments", async t => {
  const dir = await mkdtemp(join(tmpdir(), "review-upstream-main-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args) => exec("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgsign=false", ...args], { cwd: dir });
  await git("init", "-b", "main");
  await writeFile(join(dir, "base.txt"), "base\n");
  await git("add", "base.txt");
  await git("commit", "-m", "main");
  await git("switch", "--no-track", "-c", "topic");
  // Two commits on the branch: main must be preferred over HEAD~1, which would
  // hide the first one from the committed segment.
  await writeFile(join(dir, "one.txt"), "one\n");
  await git("add", "one.txt");
  await git("commit", "-m", "first topic commit");
  await writeFile(join(dir, "two.txt"), "two\n");
  await git("add", "two.txt");
  await git("commit", "-m", "second topic commit");
  await writeFile(join(dir, "base.txt"), "working\n");
  const { patch } = await reviewDiff(dir);
  assert.match(patch, /Committed changes/);
  assert.match(patch, /\+one/);
  assert.match(patch, /\+two/);
  assert.match(patch, /Working tree relative to HEAD/);
  assert.match(patch, /\+working/);
});

test("a detached HEAD without an upstream still reviews", async t => {
  const dir = await mkdtemp(join(tmpdir(), "review-detached-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args) => exec("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgsign=false", ...args], { cwd: dir });
  await git("init", "-b", "main");
  await writeFile(join(dir, "base.txt"), "base\n");
  await git("add", "base.txt");
  await git("commit", "-m", "main");
  await git("switch", "-c", "topic");
  await writeFile(join(dir, "committed.txt"), "committed\n");
  await git("add", "committed.txt");
  await git("commit", "-m", "topic");
  // `rev-parse @{upstream}` fails with "HEAD does not point to a branch" here.
  await git("checkout", "--detach");
  await writeFile(join(dir, "base.txt"), "working\n");
  const { patch } = await reviewDiff(dir);
  assert.match(patch, /Committed changes/);
  assert.match(patch, /\+committed/);
  assert.match(patch, /\+working/);
});

test("a branch without an upstream or main falls back to HEAD~1", async t => {
  const dir = await mkdtemp(join(tmpdir(), "review-upstream-parent-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args) => exec("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgsign=false", ...args], { cwd: dir });
  await git("init", "-b", "trunk");
  await writeFile(join(dir, "base.txt"), "base\n");
  await git("add", "base.txt");
  await git("commit", "-m", "root");
  await writeFile(join(dir, "base.txt"), "second\n");
  await git("add", "base.txt");
  await git("commit", "-m", "second");
  await writeFile(join(dir, "base.txt"), "working\n");
  const { patch } = await reviewDiff(dir);
  assert.match(patch, /Committed changes/);
  assert.match(patch, /\+second/);
  assert.match(patch, /\+working/);
});

test("a stale upstream configuration fails instead of falling back to main", async t => {
  const dir = await mkdtemp(join(tmpdir(), "review-upstream-stale-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args) => exec("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgsign=false", ...args], { cwd: dir });
  await git("init", "-b", "main");
  await git("commit", "--allow-empty", "-m", "main");
  await git("switch", "-c", "topic");
  await git("config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main");
  await git("config", "branch.topic.remote", "origin");
  await git("config", "branch.topic.merge", "refs/heads/gone");

  await assert.rejects(reviewDiff(dir), {
    code: 128,
    stderr: /upstream branch .* not stored as a remote-tracking branch/,
  });
});
