export const cleanupAngles = [
  ["reuse", "Find additions that duplicate an existing implementation. Identify the replacement and its location."],
  ["simplification", "Look for redundant state, unreachable branches, and complexity that can be removed while preserving behavior."],
  ["efficiency", "Identify avoidable I/O, repeated work, or unnecessary lifetime and memory costs. Explain the concrete cost."],
  ["root cause", "Check whether a workaround in a caller leaves the underlying defect intact. Identify where the change belongs."],
];
const sharedAngles = [
  ["changed lines", "Read changed hunks and their enclosing functions. Identify inputs or timing that produce incorrect behavior."],
  ["removed behavior", "Trace deleted checks, error handling and invariants. Verify that their guarantees still hold."],
  ["callers", "Follow changed contracts into callers and callees, including error paths and asynchronous boundaries."],
  ...cleanupAngles,
  ["conventions", "Check applicable Pi project instructions, including AGENTS.md and AGENTS.override.md. Cite the exact rule and conflicting line."],
];
const maxAngles = [
  ...sharedAngles,
  ["language pitfalls", "Check language or framework semantics that make the change behave unexpectedly."],
  ["wrappers", "Trace delegation, caches, and proxies for stale state, self-recursion, or lost forwarding."],
];

const format = 'Return a JSON array. Each item has file (repository-relative path), line (positive integer), summary, evidence (specific failure scenario or concrete cleanup cost), and severity (integer 1 to 4, 1 most serious). Use [] if clean.';
export function inlineReview({ operation, effort, target, limit }) {
  const angles = operation === "simplify" ? cleanupAngles : effort === "max" ? maxAngles : sharedAngles;
  return [
    "Conduct the review in this context using the available tools. Explain in the report that it was a single-reviewer run.",
    target ? "Review this target: " + JSON.stringify(target) : "Review the upstream-to-HEAD diff and staged and unstaged tracked changes. Fall back to main, then the previous commit, if there is no upstream.",
    ...angles.map(([name, task]) => name + ": " + task),
    "Merge duplicate issues and rank by severity. Back every finding with a concrete failure or cost.",
    effort === "max" ? "Recheck each candidate against its surrounding code, then make a fresh pass for missed issues." : "",
    typeof limit === "number" ? "Report at most " + limit + " findings." : "",
  ].filter(Boolean).join("\n");
}

const validList = value => Array.isArray(value) && value.every(row => row && typeof row.file === "string" && row.file.trim() &&
  Number.isSafeInteger(row.line) && row.line > 0 && typeof row.summary === "string" && row.summary.trim() &&
  typeof row.evidence === "string" && row.evidence.trim() && Number.isInteger(row.severity) && row.severity >= 1 && row.severity <= 4);

async function parallel(items, action) {
  let next = 0;
  const output = new Array(items.length);
  const run = async () => {
    while (next < items.length) {
      const i = next++;
      output[i] = await action(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(10, items.length) }, run));
  return output;
}

async function deduplicate(items, ask) {
  if (items.length < 2) return items;
  const groups = await ask("Deduplicate", "Group candidates only if they point to the same defect at the same location for the same reason. Return a JSON array of groups of zero-based indices. Cover each index exactly once. Put the best-supported description first in each group. Keep unrelated issues separate.\n" + JSON.stringify(items),
    value => Array.isArray(value) && value.every(group => Array.isArray(group) && group.length > 0) &&
      value.flat().sort((a,b) => a-b).every((id,i) => id === i) && value.flat().length === items.length);
  return groups.map(group => items[group[0]]).sort((a,b) => a.severity-b.severity);
}

export async function runWorkflow({ operation, effort, limit }, ask) {
  const cleanup = operation === "simplify";
  if (!cleanup && effort === "high") {
    const preferred = Math.max(1, Math.floor(Math.min(10, limit === "all" ? 10 : limit) / 2));
    const prompt = "Work through these eight angles sequentially yourself. Investigate up to six candidates per angle. Merge duplicates, rank by severity, and favor correctness for ties. Aim for " + preferred + " genuine findings if supported; never pad. Report " +
      (limit === "all" ? "all findings." : "at most " + limit + " findings.") + "\n" +
      sharedAngles.map(([name, text]) => name + ": " + text).join("\n") + "\n" + format;
    const findings = await ask("High review", prompt, validList);
    return cap(findings.sort((a,b) => a.severity-b.severity), limit);
  }
  const angles = cleanup ? cleanupAngles : maxAngles;
  const batches = await parallel(angles, ([angle, prompt]) =>
    ask("Finder: " + angle, prompt + (cleanup ? " Restrict suggestions to behavior-preserving changes within scope." : " Report up to eight candidates with concrete evidence.") + "\n" + format, validList));
  const pool = await deduplicate(batches.flatMap(batch => cleanup ? batch : batch.slice(0, 8)), ask);
  if (cleanup) return pool;

  const verified = await parallel(pool, async finding => {
    const vote = await ask("Verify: " + finding.file + ":" + finding.line,
      "Independently trace this candidate against the diff and surrounding code. Try to disprove it. Return a JSON object with verdict (confirmed, plausible or refuted) and reason (specific evidence). Refute only with evidence that rules out the failure.\n" + JSON.stringify(finding),
      value => value && ["confirmed", "plausible", "refuted"].includes(value.verdict) && typeof value.reason === "string" && value.reason.trim());
    return { ...finding, verdict: vote.verdict, verification: vote.reason };
  });
  const kept = verified.filter(finding => finding.verdict !== "refuted");
  const extra = await ask("Gap sweep", "Perform one fresh review for missed issues. Inspect the diff and enclosing functions, especially removed guards, changed defaults, and setup/teardown. Return up to eight additional findings distinct from the candidates below (including refuted ones).\n" + format + "\nPrevious candidates:\n" + JSON.stringify(verified), validList);
  const combined = extra.length ? await deduplicate([...kept, ...extra.slice(0,8)], ask) : kept;
  return cap(combined.sort((a,b) => a.severity-b.severity), limit);
}

function cap(findings, limit) {
  return limit === "all" ? findings : findings.slice(0, limit);
}
