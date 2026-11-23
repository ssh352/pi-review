import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
export async function reviewDiff(cwd, target = "", signal) {
  const run = async (binary, args) => {
    const { stdout } = await exec(binary, args, { cwd, signal, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    return stdout;
  };
  const git = (...args) => run("git", ["--no-pager", ...args]);
  const diff = (...args) => git("diff", "--no-ext-diff", "--no-textconv", "--no-color", ...args);
  const rev = async (ref) => {
    try { return (await git("rev-parse", "--verify", "--quiet", "--end-of-options", ref + "^{commit}")).trim(); }
    catch (err) { if (err.code === 1) return undefined; throw err; }
  };
  const pr = target.match(/^#?(\d+)$/) || target.match(/^https:\/\/[^/]+\/[^/]+\/[^/]+\/pull\/(\d+)\/?$/);
  if (pr) {
    const id = target.startsWith("https://") ? target : pr[1];
    return { patch: await run("gh", ["pr", "diff", id, "--color", "never"]), remote: "GitHub", target: id };
  }
  const mr = target.match(/^!(\d+)$/) || target.match(/^https:\/\/[^/]+\/.+\/-\/merge_requests\/(\d+)\/?$/);
  if (mr) {
    const id = target.startsWith("https://") ? target : mr[1];
    return { patch: await run("glab", ["mr", "diff", id, "--color=never"]), remote: "GitLab", target: id };
  }
  const head = await rev("HEAD");
  let paths = [];
  if (target) {
    const exists = await lstat(resolve(cwd, target)).then(() => true, (err) => {
      if (err.code === "ENOENT" || err.code === "ENOTDIR") return false;
      throw err;
    });
    const tracked = await git("--literal-pathspecs", "ls-files", "--", target);
    if (exists || tracked.trim()) paths = [target];
    else {
      const range = target.match(/^([^.\s][^\s]*?)(\.{2,3})([^.\s][^\s]*)$/);
      if (range) {
        const [left, right] = await Promise.all([rev(range[1]), rev(range[3])]);
        if (left && right) return { patch: await diff(left + range[2] + right, "--"), target };
      }
      const commit = await rev(target);
      if (!commit || !head) throw new Error("Unknown branch, revision, or path: " + target);
      if (commit !== head) {
        const base = (await git("merge-base", head, commit)).trim();
        return { patch: await diff(base, commit === base ? head : commit, "--"), target };
      }
    }
  }
  const pathspecs = paths.map(path => ":(literal)" + path);
  if (!head) return { patch: await diff("--cached", "--", ...pathspecs), target };
  const base = await rev("@{upstream}") ?? await rev("main") ?? await rev("HEAD~1");
  const committed = base ? await diff(base + "..." + head, "--", ...pathspecs) : "";
  const working = await diff(head, "--", ...pathspecs);
  const segments = [];
  if (committed) segments.push("Committed changes\n" + committed);
  if (working) segments.push("Working tree relative to HEAD\n" + working);
  return { patch: segments.join("\n"), target };
}
