import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

async function githubPatch(run, target, signal) {
  try {
    return await run("gh", ["pr", "diff", target, "--color", "never"]);
  } catch (diffError) {
    signal?.throwIfAborted();
    if (typeof diffError.code !== "number") throw diffError;
    // gh expands {owner}/{repo} from the checkout for a bare PR number.
    const url = /^https?:/.test(target) ? new URL(target) : undefined;
    const [, owner, repo, , number] = url?.pathname.split("/") ?? [];
    const endpoint = url ? `repos/${owner}/${repo}/pulls/${number}/files` : `repos/{owner}/{repo}/pulls/${target}/files`;
    try {
      const pages = await run("gh", ["api", endpoint, "--paginate", "--slurp", ...(url ? ["--hostname", url.hostname] : [])]);
      const files = JSON.parse(pages).flat();
      if (!files.length) throw new Error("The files endpoint supplied no files to verify the failed diff.");
      const changes = files.map(file => {
        if (typeof file?.filename !== "string") throw new Error("Invalid file in the pull request response.");
        const path = file.previous_filename ? file.previous_filename + " -> " + file.filename : file.filename;
        return [JSON.stringify(path) + (file.status ? " (" + file.status + ")" : ""),
          file.patch ?? "[Patch unavailable for this file. Report any coverage limitation.]"].join("\n");
      });
      return ["GitHub PR files (the combined diff was unavailable)", ...changes,
        ...(files.length >= 3000 ? ["The files endpoint may have truncated this PR. Report the coverage limit."] : [])].join("\n\n");
    } catch (filesError) {
      signal?.throwIfAborted();
      throw new Error(diffError.message + "\nCould not gather the PR files: " + filesError.message);
    }
  }
}

export const DIFF_PAGE_SIZE = 18000;

// Pi's terminal inserts the temporary image path at the cursor on paste.
function clipboardImage(word) {
  return dirname(word) === tmpdir() &&
    /^pi-clipboard-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\.(?:png|jpg|webp|gif)$/i.test(basename(word));
}

// The reference wraps the target in backticks before scanning it for mentions.
// An @ at the start is part of the target. Subsequent @files are attachments.
export async function reviewTarget(cwd, target) {
  const tokens = [...target.matchAll(/@"[^"]*"|"[^"]*"|'[^']*'|\S+/g)];
  const mentions = tokens.filter(([word], i) => (i > 0 && word.startsWith("@")) || clipboardImage(word));
  if (!mentions.length) return { target, attachments: [] };
  if (!clipboardImage(target)) {
    try {
      await lstat(resolve(cwd, target));
      return { target, attachments: [] }; // A literal filename still wins.
    } catch (error) {
      if (!["ENOENT", "ENOTDIR", "ENAMETOOLONG"].includes(error.code)) throw error;
    }
  }
  const attachments = [];
  const parts = [];
  let end = 0;
  const seen = new Set();
  for (const match of mentions) {
    const word = match[0].replace(/^@/, "");
    const mention = word.replace(/^"([^"]+)"$/, "$1");
    if (mention.endsWith(" (agent)")) continue;
    const file = /^([^#]+)(?:#L(\d+)(?:-(\d+))?)?(?:#[^#]*)?$/.exec(mention);
    if (!file) continue;
    parts.push(target.slice(end, match.index));
    end = match.index + match[0].length;
    if (seen.has(mention)) continue;
    seen.add(mention);
    const [, path, start, last] = file;
    const offset = Number(start);
    const limit = Number(last ?? start) - offset + 1;
    const args = start && Number.isSafeInteger(offset) && offset > 0 && Number.isSafeInteger(limit) && limit > 0
      ? { path, offset, limit } : { path };
    attachments.push({ mention, args });
  }
  parts.push(target.slice(end));
  return { target: parts.join("").trim(), attachments };
}

export function diffPage(patch, cursor) {
  const id = createHash("sha256").update(patch).digest("hex");
  let offset = 0;
  if (cursor !== undefined) {
    const match = /^([a-f0-9]{64}):(\d+)$/.exec(cursor);
    if (!match || match[1] !== id) throw new Error("The diff changed or the cursor is invalid. Read the first page again.");
    offset = Number(match[2]);
    if (!Number.isSafeInteger(offset) || offset < 1 || offset >= patch.length || offset % DIFF_PAGE_SIZE !== 0) throw new Error("Invalid diff page offset.");
  }
  const end = offset + DIFF_PAGE_SIZE;
  const next = end < patch.length ? id + ":" + end : undefined;
  return { content: [{ type: "text", text: (next ? "Read the next page with cursor " + next + ".\n\n" : "") +
    (patch.slice(offset, end) || "The diff is empty.") }], details: { next, emptyDiff: !patch.length } };
}

async function gitLabCheckout(cwd, signal) {
  const git = async (...args) => (await exec("git", args, { cwd, signal })).stdout.trim();
  try {
    const remotes = (await git("remote")).split("\n").filter(Boolean);
    if (!remotes.length) return false;
    const url = await git("remote", "get-url", remotes.includes("origin") ? "origin" : remotes[0]);
    const host = url.includes("://") ? new URL(url).hostname : /^(?:[^@:/]+@)?([^:/]+):/.exec(url)?.[1];
    return ["gitlab.com", "altssh.gitlab.com"].includes(host?.toLowerCase());
  } catch (error) {
    signal?.throwIfAborted();
    if (error.code === 128 || error instanceof TypeError) return false;
    throw error;
  }
}

export function gitLabReference(target) {
  if (/^[#!]?\d+$/.test(target)) return { id: target.replace(/^[#!]/, "") };
  let url;
  try { url = new URL(target); } catch { return; }
  if (!["http:", "https:"].includes(url.protocol)) return;
  const match = /^(\/(?:[\w.-]+\/)+[\w.-]+)\/-\/merge_requests\/(\d+)(?:\/.*)?$/.exec(url.pathname);
  if (match) return { id: match[2], repo: url.origin + match[1] };
}

export async function reviewHost(cwd, target, signal) {
  if (/^!\d+$/.test(target) || gitLabReference(target)?.repo) return "GitLab";
  if (/^https?:\/\/[^/\s?#]+\/[^/\s?#]+\/[^/\s?#]+\/pull\/\d+(?:\/(?:files|changes|commits|checks))?\/?(?:[?#]\S*)?$/i.test(target)) return "GitHub";
  if (/^#?\d+$/.test(target)) return await gitLabCheckout(cwd, signal) ? "GitLab" : "GitHub";
}

export async function finderBudget(cwd, target, signal) {
  const range = target || "@{upstream}...HEAD";
  if (target && (target.length > 256 || !/^[@\w][@\w./~^-]*\.\.\.?[@\w][@\w./~^-]*$/.test(target))) return "";
  try {
    const { stdout } = await exec("git", [
      "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=", "-c", "core.askPass=",
      "diff", "--no-ext-diff", "--no-textconv", "--numstat", "--end-of-options", range, "--",
    ], { cwd, timeout: 5000, signal, maxBuffer: 64 * 1024 * 1024 });
    let lines = 0;
    for (const match of stdout.matchAll(/^(\d+)\t(\d+)\t/gm)) lines += Number(match[1]) + Number(match[2]);
    if (!lines) return "";
    const count = Math.min(8, Math.max(2, Math.ceil(lines / 150)));
    // With no explicit target, the upstream range is a lower bound because it
    // omits uncommitted changes.
    if (!target)
      return "The committed diff (@{upstream}...HEAD) is about " + lines + " lines. Uncommitted changes aren't counted here, so treat this as a floor — start with about " + count + " finder subagents (min 2, max 8) and scale up if Phase 0 finds additional working-tree scope.\n\n";
    return "This diff is about " + lines + " lines. Spawn about " + count + " finder subagents (min 2, max 8) — scale your investigation depth to the diff size rather than using a fixed large fleet.\n\n";
  } catch {
    return "";
  }
}
// null means no staged prefix. An empty path selects the entire index.
export function stagedPath(target) {
  const match = /^(?:--staged|--cached|staged changes)(?:\s+(?:(?:to|in|for)\s+)?(.+))?$/i.exec(target);
  return match && (match[1] ?? "");
}

export async function reviewDiff(cwd, target = "", signal, { allowUnresolved = false, staged = false } = {}) {
  const run = async (binary, args, env) => {
    const { stdout } = await exec(binary, args, { cwd, signal, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    return stdout;
  };
  const git = (...args) => run("git", ["--no-pager", ...args]);
  const diff = (...args) => git("diff", "--no-ext-diff", "--no-textconv", "--no-color", ...args);
  const mergeBase = async (a, b) => {
    try { return (await git("merge-base", a, b)).trim(); }
    catch (error) { if (error.code === 1) return undefined; throw error; }
  };
  const rev = async (ref, { allowMissingUpstream = false } = {}) => {
    const env = allowMissingUpstream ? { ...process.env, LC_ALL: "C" } : undefined;
    // Keep Git's diagnostic when deciding whether an upstream is absent or invalid.
    const quiet = allowMissingUpstream ? [] : ["--quiet"];
    try {
      return (await run("git", ["--no-pager", "rev-parse", "--verify", ...quiet, "--end-of-options", ref + "^{commit}"], env)).trim();
    } catch (error) {
      if (!allowMissingUpstream && error.code === 1) return undefined;
      // Git also uses exit 128 when the branch has no upstream or HEAD is detached.
      if (allowMissingUpstream && error.code === 128 &&
          /^fatal: (?:no upstream configured for branch '[^\r\n]+'|HEAD does not point to a branch)\r?$/m.test(error.stderr ?? "")) {
        return undefined;
      }
      throw error;
    }
  };
  const isRepo = async () => {
    try { await git("rev-parse", "--git-dir"); return true; }
    catch { return false; }
  };
  // Interpret explicit staged intent, while preserving a literal filename with
  // that spelling. Keep the original working-tree comparison for other requests.
  const stagedTarget = stagedPath(target);
  if (stagedTarget !== null && !await lstat(resolve(cwd, target)).catch(error => {
    if (["ENOENT", "ENOTDIR", "ENAMETOOLONG"].includes(error.code)) return;
    throw error;
  })) {
    staged = true;
    if (stagedTarget === "``") throw new Error("Empty backtick-quoted staged path.");
    target = stagedTarget.replace(/^"([^"]*)"$|^'([^']*)'$|^`([^`]+)`$/, (_, a, b, c) => a ?? b ?? c);
  }
  if (staged) {
    return { patch: await diff("--cached", "--", ...(target ? [":(literal)" + target] : [])), target, staged };
  }
  const remote = await reviewHost(cwd, target, signal);
  if (remote) {
    const id = target.replace(/^[!#]/, "");
    let patch;
    if (remote === "GitLab") {
      const mr = gitLabReference(target);
      patch = await run("glab", ["mr", "diff", mr.id, ...(mr.repo ? ["-R", mr.repo] : []), "--color=never"]);
    } else patch = await githubPatch(run, id, signal);
    return { patch, remote, target: id };
  }
  // Outside a work tree every later git call fails with "fatal: not a git
  // repository" (exit 128, above `rev`'s exit-1 tolerance). Say it in one line
  // instead of leaking that command error to the caller.
  if (!(await isRepo())) {
    throw new Error(
      "Not a Git repository: " + cwd + ". The review reads the diff from a Git work tree; pass a PR/merge-request reference, or run it inside the repository you want reviewed.",
    );
  }
  const head = await rev("HEAD");
  const base = head && (await rev("@{upstream}", { allowMissingUpstream: true }) ?? await rev("main") ?? await rev("HEAD~1"));
  const common = base && (base === head ? head : await mergeBase(base, head));
  let paths = [];
  const added = [];
  const nestedRepos = [];
  if (target) {
    const stat = await lstat(resolve(cwd, target)).catch(err => {
      if (err.code === "ENOENT" || err.code === "ENOTDIR" || (allowUnresolved && err.code === "ENAMETOOLONG")) return;
      throw err;
    });
    const tracked = await git("--literal-pathspecs", "ls-files", "--", target);
    if (stat || tracked.trim()) {
      paths = [target];
      const untracked = stat?.isDirectory()
        ? (await git("--literal-pathspecs", "ls-files", "--others", "--exclude-standard", "-z", "--", target))
          .split("\0").filter(Boolean)
        : !tracked && (stat?.isFile() || stat?.isSymbolicLink()) ? [target] : [];
      for (const path of untracked) {
        if (path.endsWith("/")) {
          nestedRepos.push(path);
          continue;
        }
        // --no-index uses exit 1 to signal a difference, including a new empty file.
        try { added.push(await diff("--no-index", "--", "/dev/null", path)); }
        catch (error) {
          if (error.code !== 1 || !error.stdout) throw error;
          added.push(error.stdout);
        }
      }
    }
    else {
      const range = target.match(/^([^.\s][^\s]*?)(\.{2,3})([^.\s][^\s]*)$/);
      if (range) {
        const [left, right] = await Promise.all([rev(range[1]), rev(range[3])]);
        if (left && right) return { patch: await diff(left + range[2] + right, "--"), target };
      }
      const commit = await rev(target);
      if (!commit || !head) {
        // Staged deletions disappear from the index. A committed deletion can
        // disappear from HEAD too, while its old path still belongs to the diff.
        const trees = [...new Set([head, common].filter(Boolean))];
        const previous = await Promise.all(trees.map(tree => git("--literal-pathspecs", "ls-tree", "--name-only", tree, "--", target)));
        if (!previous.some(names => names.trim())) {
          // A foreground reviewer can interpret target text and read each
          // resolved diff. A missing patch is distinct from an empty patch.
          if (allowUnresolved) return { target };
          throw new Error("Unknown branch, revision, or path: " + target);
        }
        paths = [target];
      } else {
        const branch = allowUnresolved && await git("show-ref", "--verify", "--quiet", "refs/heads/" + target)
          .then(() => true, error => {
            if (error.code === 1) return false;
            throw error;
          });
        if (branch) {
          return { target, branch: target };
        }
        if (commit !== head) {
          const common = (await git("merge-base", head, commit)).trim();
          return { patch: await diff(common, commit === common ? head : commit, "--"), target };
        }
      }
    }
  }
  const pathspecs = paths.map(path => ":(literal)" + path);
  const committed = common && common !== head ? await diff(common, head, "--", ...pathspecs) : "";
  const working = await diff(head || "--cached", "--", ...pathspecs);
  const segments = [];
  if (committed) segments.push("Committed changes\n" + committed);
  if (working) segments.push(head ? "Working tree relative to HEAD\n" + working : working);
  if (added.length) segments.push("Untracked files\n" + added.join("\n"));
  const scopeNotice = nestedRepos.length ? "Skipped untracked nested Git repositories: " +
    nestedRepos.map(path => JSON.stringify(path)).join(", ") : undefined;
  if (scopeNotice) segments.push(scopeNotice);
  if (base && !common) {
    const notice = "No merge base was available for the committed comparison.";
    if (!segments.length) throw new Error(notice + " The working-tree diff is empty.");
    segments.unshift(notice + " Reviewing the available working-tree changes.");
  }
  return { patch: segments.join("\n"), target, ...(scopeNotice ? { scopeNotice } : {}) };
}
