import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trimEnd();
const stable = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const header = /^(?:\p{Extended_Pictographic}\uFE0F?[ \t]*)?([\w-]+)(?:\([^)\r\n]+\))?(!)?:[ \t]+\S/u;

export function releaseBump(messages) {
  let bump;
  for (const message of messages) {
    const match = header.exec(message);
    if (match?.[2] || /^BREAKING[ -]CHANGE:[ \t]+\S/m.test(message)) return "manual";
    const type = match?.[1].toLowerCase();
    if (type === "feat") bump = "minor";
    if (type === "fix" || type === "perf") bump ??= "patch";
  }
  return bump;
}

function taggedCommit(version) {
  const tag = `v${version}`;
  if (git("tag", "--list", tag)) return git("rev-parse", `refs/tags/${tag}^{commit}`);
}

function automaticVersion(latest, published) {
  // Releases before this workflow have no tag. npm records their source commit.
  const base = taggedCommit(latest) ?? published.gitHead;
  if (!/^[a-f0-9]{40}$/.test(base)) throw new Error(`Missing release commit for v${latest}`);
  git("merge-base", "--is-ancestor", base, "HEAD");
  const messages = git("log", "-z", "--format=%B", `${base}..HEAD`).split("\0");
  const bump = releaseBump(messages);
  if (bump === "manual") {
    console.log("::warning::Breaking change detected. Commit a new package.json version to release.");
    return;
  }
  if (!bump) {
    console.log(`No releasable changes since v${latest}.`);
    return;
  }
  const [major, minor, patch] = latest.split(".").map(Number);
  return bump === "minor" ? `${major}.${minor + 1}.0` : `${major}.${minor}.${patch + 1}`;
}

function nextVersion(registry) {
  const { name, version } = JSON.parse(git("show", "HEAD:package.json"));
  const latest = registry["dist-tags"]?.latest;
  const published = registry.versions?.[latest];
  if (name !== "@ssh352/pi-review" || registry.name !== name || !published ||
      !stable.test(version) || !stable.test(latest)) {
    throw new Error("Expected stable versions of @ssh352/pi-review in Git and npm");
  }

  // A higher committed version is a manual release or a retry after the tag was pushed.
  const target = version === latest ? automaticVersion(latest, published) : version;
  if (!target) return;
  if (target.localeCompare(latest, "en", { numeric: true }) <= 0 || Object.hasOwn(registry.versions, target)) {
    throw new Error(`Expected an unpublished version newer than ${latest}, got ${target}`);
  }
  const tagged = taggedCommit(target);
  if (tagged && tagged !== git("rev-parse", "HEAD")) {
    throw new Error(`v${target} already points to another commit. Retry its failed publish job first.`);
  }
  return target;
}

if (import.meta.main) {
  const version = nextVersion(JSON.parse(readFileSync(0, "utf8")));
  if (version) {
    console.log(`Ready to release v${version}`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\n`);
  }
}
