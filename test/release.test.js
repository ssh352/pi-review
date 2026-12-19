import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { releaseBump } from "../.github/scripts/release.mjs";

test("release bumps recognize emoji, scopes and the highest change across all commits", () => {
  assert.equal(releaseBump(["🐛 fix: preserve selection"]), "patch");
  assert.equal(releaseBump(["⚡️ perf(worker): reuse results"]), "patch");
  assert.equal(releaseBump(["fix: typo", "✨ feat(ui): add shortcuts", "perf: cache"]), "minor");
  assert.equal(releaseBump(["feat: support previews"]), "minor");
  assert.equal(releaseBump([
    "✅ test: cover limits", "🚀 ci: run tests", "chore: cleanup", "refactor: move helpers",
    "📝 docs: update examples\n\nfeat: example subject", "Merge branch 'fix: typo'",
  ]), undefined);
});

test("breaking changes block automation even alongside features and fixes", () => {
  for (const message of [
    "feat!: change defaults", "♻️ refactor(cli)!: drop flags",
    "fix: update parser\n\nBREAKING CHANGE: new grammar", "chore: upgrade\n\nBREAKING-CHANGE: new peer",
  ]) {
    assert.equal(releaseBump(["feat: new option", message, "fix: typo"]), "manual");
  }
});

function repository(t) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-review-release-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const name = "@ssh352/pi-review";
  function commit(message, version) {
    if (version) writeFileSync(join(cwd, "package.json"), JSON.stringify({ name, version }));
    git("add", "package.json");
    git("commit", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  }
  git("init", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  git("config", "commit.gpgsign", "false");
  const gitHead = commit("feat: already shipped", "0.4.0");
  const registry = { name, "dist-tags": { latest: "0.4.0" }, versions: { "0.4.0": { gitHead } } };
  function plan() {
    const output = join(cwd, "output");
    writeFileSync(output, "");
    execFileSync(process.execPath, [fileURLToPath(new URL("../.github/scripts/release.mjs", import.meta.url))], {
      cwd, input: JSON.stringify(registry), env: { ...process.env, GITHUB_OUTPUT: output }, stdio: "pipe",
    });
    return readFileSync(output, "utf8").trim();
  }
  return { commit, git, plan, registry };
}

test("release planning starts at npm gitHead and includes earlier pushes", t => {
  const { commit, plan } = repository(t);
  commit("✅ test: cover review tools");
  assert.equal(plan(), "");
  commit("fix: correct output");
  assert.equal(plan(), "version=0.4.1");
  commit("✨ feat: support history");
  commit("ci: tune tests");
  assert.equal(plan(), "version=0.5.0");
});

test("a manual version unlocks a breaking release and retries reuse the same tag", t => {
  const { commit, git, plan, registry } = repository(t);
  commit("fix: change output\n\nBREAKING CHANGE: new format");
  commit("feat: export results");
  assert.equal(plan(), "");
  commit("chore: release 0.10.0", "0.10.0");
  assert.equal(plan(), "version=0.10.0");
  git("tag", "--no-sign", "v0.10.0");
  assert.equal(plan(), "version=0.10.0");
  commit("fix: missing results");
  assert.throws(plan, /already points to another commit/);
  registry["dist-tags"].latest = "0.10.0";
  registry.versions["0.10.0"] = {};
  assert.equal(plan(), "version=0.10.1");
});

test("release planning refuses missing history and already published versions", t => {
  const { commit, plan, registry } = repository(t);
  commit("fix: correct output");
  registry.versions["0.4.1"] = {};
  assert.throws(plan, /Expected an unpublished version/);
  delete registry.versions["0.4.0"].gitHead;
  assert.throws(plan, /Missing release commit/);
});
