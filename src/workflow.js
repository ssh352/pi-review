// Reviewer prompts and stage topology for Pi.
//
// Pi selects its default recipe by effort (cells.js):
//   low          -> one diff pass
//   medium, high -> eight inline angles with deduplication
//   xhigh        -> ten inline angles and a sweep
//   max          -> fan-out, verification and a sweep
// Upstream spawns the Task tool for the fan-out; pi's `ask` stages are that
// fan-out. Every prompt body below is the upstream string, and the only
// substitutions are the ones listed here. Nothing in a prompt body is
// re-worded: if a sentence cannot be the upstream sentence, it goes in this
// table with the reason it cannot.
//
//   upstream `gt`            -> `subagent`   pi's delegation tool has that name.
//   upstream `yI`            -> `report_findings`   pi's tool has that name.
//   upstream `Read`/`Grep`   -> unchanged     pi ships the same tool names.
//   upstream phase 0 (`q`)   -> `phase0`      the diff reaches a stage as
//                            `Patch`, so the read instruction states that
//                            instead of naming Git diff calls.
//   conventions              -> Pi reads AGENTS.md and AGENTS.override.md,
//                            including user-level rules in the Pi agent
//                            directory. It applies Pi's override precedence.
//   upstream verifier spawn  -> `verifyPrompt`   upstream never writes a
//                            verifier prompt: `Xt`/`$s` address the
//                            orchestrator and only say to spawn one. The stage
//                            therefore carries upstream's verdict doctrine
//                            (`Ds`, or `Ms` for the recall cell) verbatim plus
//                            the candidate, and exactly one line naming the
//                            reply shape the stage protocol validates. The
//                            fan-out recall cells also keep upstream `ro`'s
//                            "Do NOT drop on uncertainty." on its own line;
//                            "This is recall mode — a single non-REFUTED vote
//                            carries the finding." is dropped because the
//                            stage returns one vote per candidate by protocol.
//   upstream per-angle finder-> `finderPrompt`   upstream spawns each finder
//                            with its angle body and no prompt of its own, so
//                            a finder stage is the angle body, `le`,
//                            `candidateRules` and the output contract, all
//                            upstream verbatim; no launch sentence is needed
//                            because a stage cannot spawn. The tag line is the
//                            cell tag without its `→ ≤N findings` tail: a
//                            finder is capped by `perAngle`, not by the cell.
//   upstream sweep finder    -> `sweepPrompt`    `Us` verbatim, then the output
//                            contract and the verified candidates (the state
//                            upstream keeps in context and a stage must be
//                            handed).
//   upstream /simplify `dr`
//   and `cr`                 -> `simplifyReview`   verbatim apart from the two
//                            tool names and the `q` -> `phase0` block; the
//                            target prefix is the command's `Review target:`.
//   upstream `eo`/`Jt`       -> `reportContract`/`jsonContract`   the tool
//                            contract and the JSON-block contract, verbatim
//                            apart from the two tool names above.
// A fan-out cell adds a stage spine around upstream prompt text. Which lines
// have no upstream counterpart, concretely:
//   finderPrompt   every line is upstream except the first, the cell tag
//                  (`high effort → 3+5 angles × 6 candidates …`): upstream
//                  spawns the finder itself and prints the tag only to the
//                  orchestrator, so the stage needs it to know what it is.
//   verifyPrompt   `Ds`/`Ms` verbatim, then two pi-only lines: `Candidate:`
//                  plus the JSON, and "Return one JSON object with `verdict` …"
//                  — the stage protocol validates that shape, upstream's
//                  verifier answers into the orchestrator's context instead.
//   sweepPrompt    `Us` verbatim, then the contract, then `Previous candidates:`
//                  plus the verified JSON: upstream keeps that list in context,
//                  a stage must be handed it.
// The inline cells have no spine at all: `inlineAnglesPrompt`, `singlePassPrompt`
// and `minimalPrompt` are `mo`/`Bs`, `to`/`oo`/`ho` and `tt` end to end, which is
// why the parity harness compares those three without normalising anything but
// `phase0`, the conventions angle and the tt gather sentence.
// Text that is pi-only (coverage notes, `deduplicate`'s JSON grouping format,
// the stage prompts' JSON protocols, and `inlineReview`'s assembly) is marked
// as such where it appears.
// Upstream has no /code-review text for those because it runs them inside one
// model context instead of as separate stages.

import { cellFor } from "./cells.js";
import { findingsFrom, groupsFrom, verdictFrom } from "./parse.js";
// Output cap, from upstream `Pe = 32` (chunk-00828.js:2214).
import { MAX_FINDINGS } from "./schema.js";

export { MAX_FINDINGS };

// ---- upstream prompt bodies, verbatim (chunk-00828.js:1318-1505) ------------

// q, adapted only where pi already did the work: the diff arrives in the task.
// Phase 0 is the one block that cannot keep upstream's words: `q` (verbatim.js
// :52-54) tells the model to RUN `git diff @{upstream}...HEAD` and `git diff
// HEAD`. A stage receives the captured diff as `Patch` and its tools are
// read-only, so that instruction would order a call it cannot make; only the
// last sentence, "Treat this diff as the review scope.", survives unchanged.
const phase0 = `## Phase 0 — Gather the diff

The unified diff under review is in this task as \`Patch\`: \`git diff
@{upstream}...HEAD\` (or main / HEAD~1 when there is no upstream) unioned with
the working-tree changes, or the PR, branch, or path target that was passed as
an argument. Treat this diff as the review scope.
`;

// Angle A (As)
const angleA = `### Angle A — line-by-line diff scan

Read every hunk in the diff, line by line. Then Read the enclosing function for
each hunk — bugs in unchanged lines of a touched function are in scope (the PR
re-exposes or fails to fix them). For every line ask: what input, state, timing,
or platform makes this line wrong? Look for inverted/wrong conditions,
off-by-one, null/undefined deref, missing \`await\`, falsy-zero checks,
wrong-variable copy-paste, error swallowed in catch, unescaped regex metachars.
`;

// Angle B (xs)
const angleB = `### Angle B — removed-behavior auditor

For every line the diff DELETES or replaces, name the invariant or behavior it
enforced, then search the new code for where that invariant is re-established.
If you can't find it, that's a candidate: a removed guard, a dropped error
path, a narrowed validation, a deleted test that was covering a real case.
`;

// Angle C (Is)
const angleC = `### Angle C — cross-file tracer

For each function the diff changes, find its callers (Grep for the symbol) and
check whether the change breaks any call site: a new precondition, a changed
return shape, a new exception, a timing/ordering dependency. Also check callees:
does a parallel change in the same PR make a call unsafe?
`;

// Angle D (Ps)
const angleD = `### Angle D — language-pitfall specialist

Scan for the classic pitfalls of the diff's language/framework — for example:
JS falsy-zero, \`==\` coercion, closure-captured loop var; Python mutable default
args, late-binding closures; Go nil-map write, range-var capture; SQL injection;
timezone/DST drift; float equality. Flag any instance the diff introduces.
`;

// Angle E (Ls)
const angleE = `### Angle E — wrapper/proxy correctness

When the PR adds or modifies a type that wraps another (cache, proxy, decorator,
adapter): check that every method routes to the wrapped instance and not back
through a registry/session/global — e.g. a caching provider holding a
\`delegate\` field that resolves IDs via \`session.get(...)\` instead of
\`delegate.get(...)\` will re-enter the cache or recurse. Also check that the
wrapper forwards all the methods the callers actually use.
`;

// Reuse (zt wraps ge)
const reuseTask = `Flag new code that re-implements something the codebase
already has — Grep shared/utility modules and files adjacent to the change,
and name the existing helper to call instead.
`;
const angleReuse = `### Reuse

The angles above hunt for bugs; this one and the next two hunt for cleanup in
the changed code. ${reuseTask}`;

// The same sentence the fan-out cells use to keep lazy finders honest (no/io).
const candidateRules = `Pass every candidate with a nameable failure scenario through — finders that
silently drop half-believed candidates bypass the verify step and are the
dominant cause of misses.`;

// mo's version of the same sentence: the inline cells have no verify step, and
// upstream drops that clause there rather than re-wording it.
const candidateRulesInline = `Pass every candidate with a nameable failure scenario through — finders that
silently drop half-believed candidates are the dominant cause of misses.`;

// dr / cr: the finding shape each cleanup agent returns (upstream /simplify).
const cleanupReturn = `Each returns its findings with \`file\`, \`line\`, a
one-line \`summary\`, and the concrete cost (what is duplicated, wasted, or
harder to maintain).`;

// Qe / Fs / js: what the cells say when the delegation tool is missing.
const Qe = `If the subagent tool is not available in your current tool set, do not error — perform each angle (and each verification) yourself, sequentially, in this context.`;
const Fs = `The subagent tool isn't available in this context, so the usual
multi-agent fan-out and subagent verify pass can't run. Work through every
angle below yourself, in this same context, in one pass — do not skip angles
for lack of fan-out. Re-check each candidate against the diff before keeping
it; drop anything you can't back up with a concrete failure scenario.
`;
const js = `
State clearly in your summary that this was a single-pass review done without
the subagent tool, not the full multi-agent fan-out, so whoever reads
it isn't misled about what actually ran.
`;

// Simplification (Q)
const angleSimplification = `### Simplification

Flag unnecessary complexity the diff adds: redundant or derivable state,
copy-paste with slight variation, deep nesting, dead code left behind. Name
the simpler form that does the same job.
`;

// Efficiency (te)
const angleEfficiency = `### Efficiency

Flag wasted work the diff introduces: redundant computation or repeated I/O,
independent operations run sequentially, blocking work added to startup or
hot paths. Also flag long-lived objects built from closures or captured
environments — they keep the entire enclosing scope alive for the object's
lifetime (a memory leak when that scope holds large values); prefer a
class/struct that copies only the fields it needs. Name the cheaper
alternative.
`;

// Altitude (oe)
const angleAltitude = `### Altitude

Check that each change fixes the root cause at the right depth rather than
patching a symptom with a fragile bandaid. Special cases layered on shared
infrastructure are a sign the fix isn't deep enough — prefer the simpler, more
general change to the underlying mechanism over adding special cases, and name
that change.
`;

// Conventions (me). Use Pi's instruction files and precedence rules.
const angleConventions = `### Conventions (AGENTS.md)

Find the AGENTS.md files that govern the changed code: the user-level
AGENTS.md in the pi agent directory, the repo-root AGENTS.md, plus any
AGENTS.md or AGENTS.override.md in a directory that is an ancestor of a
changed file (a directory's AGENTS.md only applies to files at or below it).
Read each one that exists, then check the diff for clear violations of the
rules they state.

Only flag a violation when you can quote the exact rule and the exact line
that breaks it — no style preferences, no vague "spirit of the doc"
inferences. In the finding, name the AGENTS.md path and quote the rule so the
report can cite it. If no AGENTS.md applies, return nothing for this angle.

Pi ships two rule files per directory, AGENTS.md and AGENTS.override.md.
Read both files wherever they exist.
Apply the user-level rules first, then repository rules from root to leaf.
A more deeply nested rule wins a conflict for files in its subtree.
Within one directory, AGENTS.override.md wins a conflict with AGENTS.md.
Keep every nonconflicting rule from both files.
`;

// le: the shape cleanup candidates share and the cap rule.
const outranks = "Correctness bugs always outrank cleanup,\naltitude, and conventions findings when the output cap forces a cut.";
const le = "Cleanup, altitude, and conventions candidates use the same\n`file`/`line`/`summary` shape; in `failure_scenario`, state the concrete\ncost (what is duplicated, wasted, harder to maintain, or which AGENTS.md rule\nis broken) instead of a crash. " + outranks + "\n";

// Ds: the three verify verdicts.
const verdictDefs = `- **CONFIRMED** — can name the inputs/state that trigger it and the wrong
  output or crash. Quote the line.
- **PLAUSIBLE** — mechanism is real, trigger is uncertain (timing, env,
  config). State what would confirm it.
- **REFUTED** — factually wrong (code doesn't say that) or guarded elsewhere.
  Quote the line that proves it.`;

// Xt: the verify phase the max cell runs.
const verifyThreeState = `## Phase 2 — Verify (1-vote, 3-state)

Dedup candidates that point at the same line/mechanism, keeping the one with
the most concrete failure scenario. For each remaining candidate, run **one
verifier** via the subagent tool: give it the diff, the relevant
file(s), and the candidate, and have it return exactly one of:

${verdictDefs}

Keep candidates where the vote is CONFIRMED or PLAUSIBLE.
`;

// Qt / Us: the sweep.
const sweepFocus = `moved/extracted code that dropped a guard
or anchor; second-tier footguns (dataclass default evaluated once, \`hash()\`
non-determinism, lock-scope shrink, predicate methods with side effects);
setup/teardown asymmetry in tests; config defaults flipped.`;

const sweep = `## Phase 3 — Sweep for gaps

Run **one more finder** as a fresh reviewer who has the verified list. Re-read
the diff and enclosing functions looking ONLY for defects not already listed.
Do not re-derive or re-confirm anything already there — the job is gaps. Focus
on what the first pass tends to miss: ${sweepFocus}

Surface **up to 8 additional candidates**, each naming a defect not already on
the list. If nothing new, return an empty sweep — do not pad.
`;

// ---- output contracts: eo (report tool) and Jt (JSON block) -----------------

const findingsWord = count => (count === 1 ? "finding" : "findings");
const H = stated => (stated === "all" ? "all findings" : "≤" + stated + " " + findingsWord(stated));
const ye = stated => (stated === "all" ? "**every finding**" : "at most **" + stated + " " + findingsWord(stated) + "**");

export const reportContract = stated => `## Output

Call the report_findings tool once to report this review's results
with \`{level, findings}\`. \`findings\` is ${stated === "all" ? "every finding that survives, no maximum," : `at most ${stated} ${stated === 1 ? "entry" : "entries"}`} ranked
most-severe first; each entry has \`file\`, \`line\`, \`summary\`,
\`short_summary\` — the claim compressed to ≤60 characters, no rationale
or consequence clause — \`failure_scenario\`, and \`category\` — a short kebab-case slug for the angle
that produced it (\`correctness\`, \`simplification\`, \`efficiency\`,
\`reuse\`, \`altitude\`, \`conventions\`, or a more specific slug like
\`test-coverage\` when one fits better) — plus \`verdict\` when a verify pass
produced one. ${stated === "all" ? "Keep every finding that survives. There is no maximum." : `If more than ${stated} survive, keep the ${stated} most severe.`} If
nothing survives verification, call it with an empty array. Do not also print
the findings as text, and do not create or publish an artifact of the review -
the tool call is the report.
`;

export const jsonContract = stated => `## Output

Return findings as a JSON array ${stated === "all" ? "with one object for every finding that survives, no maximum" : `of at most ${stated} ${stated === 1 ? "object" : "objects"}`}:

\`\`\`json
[
  {
    "file": "path/to/file.ext",
    "line": 123,
    "summary": "one-sentence statement of the bug",
    "failure_scenario": "concrete inputs/state → wrong output/crash"
  }
]
\`\`\`

Ranked most-severe first. ${stated === "all" ? "Keep every finding that survives. There is no maximum." : `If more than ${stated} survive, keep the ${stated} most
severe.`} If nothing survives verification, return \`[]\`. Do not call the
report_findings tool even if it is available - this review's
output contract is the JSON block above.
`;

// uo: the "target at least N" floor injected into the output contract.
function withFloor(contract, stated, cellCap) {
  const floor = Math.max(1, Math.floor((stated === "all" ? cellCap : Math.min(stated, cellCap)) / 2));
  return contract
    .replace("## Output\n", "## Output\n\nTarget **at least " + floor + " " + findingsWord(floor) + "**. If fewer genuine findings exist, emit what you have — do not invent to hit the floor.\n")
    .replace(/nothing survives verification/g, "nothing survives");
}

// ---- angles -----------------------------------------------------------------

const angle = (name, category, text) => ({ name, category, text });

const correctnessAngles = [
  angle("diff scan", "correctness", angleA),
  angle("removed behavior", "correctness", angleB),
  angle("callers", "correctness", angleC),
];

const simplification = angle("simplification", "simplification", angleSimplification);
const efficiency = angle("efficiency", "efficiency", angleEfficiency);
const altitude = angle("altitude", "altitude", angleAltitude);
export const cleanupAngles = [angle("reuse", "reuse", angleReuse), simplification, efficiency];
const simplifyAngles = [
  angle("reuse", "reuse", "### Reuse\n\n" + reuseTask),
  simplification,
  efficiency,
  altitude,
];

const extraCorrectnessAngles = [
  angle("language pitfalls", "correctness", angleD),
  angle("wrappers", "correctness", angleE),
];

const contextAngles = [altitude, angle("conventions", "conventions", angleConventions)];

// Te: 3 correctness + 3 cleanup + 1 altitude + 1 conventions = 8 angles.
const sharedAngles = [...correctnessAngles, ...cleanupAngles, ...contextAngles];

// Kt: 5 correctness + 3 cleanup + 1 altitude + 1 conventions = 10 angles.
const maxAngles = [...correctnessAngles, ...extraCorrectnessAngles, ...cleanupAngles, ...contextAngles];

// le's ordering: correctness bugs outrank everything else when the cap cuts.
const CATEGORY_RANK = { correctness: 0, reuse: 1, simplification: 1, efficiency: 1, altitude: 2, conventions: 3 };
function candidate(finding, angle) {
  const category = finding.category || angle || "correctness";
  return {
    finding: { ...finding, category },
    rank: Object.hasOwn(CATEGORY_RANK, category) ? CATEGORY_RANK[category] : CATEGORY_RANK[angle],
  };
}

function finalFindings(candidates, limit) {
  return candidates.toSorted((a, b) => (a.rank ?? 1) - (b.rank ?? 1))
    .slice(0, statedOf(limit)).map(item => item.finding);
}

function singleContextFindings(findings, limit) {
  // Inline results have no independent angle. Leave specific slugs in the
  // model's ranked positions and enforce the known tiers in the remaining slots.
  const specific = finding => finding.category && !Object.hasOwn(CATEGORY_RANK, finding.category);
  const known = findings.filter(finding => !specific(finding))
    .sort((a, b) => (CATEGORY_RANK[a.category] ?? 1) - (CATEGORY_RANK[b.category] ?? 1));
  let next = 0;
  return findings.slice(0, statedOf(limit)).map(finding => specific(finding) ? finding : known[next++]);
}

const statedOf = limit => limit === "all" ? MAX_FINDINGS : Math.min(limit, MAX_FINDINGS);

// ---- stages -----------------------------------------------------------------

const acceptFindings = value => findingsFrom(value);
acceptFindings.report = true;

// The lead-ins, verbatim from the cells that use them.
const leadInPrecision = `You are reviewing for **precision** at medium effort: every finding you surface
should be one a maintainer would act on.`;

const leadInHigh = `You are reviewing for **recall** at high effort: catch every real bug a careful
reviewer would catch in one sitting. At this level, catching real bugs matters
more than avoiding false positives. Err on the side of surfacing.`;

const leadInXhigh = `You are reviewing for **recall** at extra-high effort: catch every real bug. At
this level, catching real bugs matters more than avoiding false positives — a
missed bug ships. Err on the side of surfacing.`;

const leadInMax = `You are reviewing for **recall** at maximum effort: catch every real bug. At
this level, catching real bugs matters more than avoiding false positives — a
missed bug ships. Err on the side of surfacing.`;

const leadInCorrectness = `You are reviewing for **correctness bugs**: surface every plausible bug. At this
level, catching real bugs matters more than avoiding false positives — err on
the side of surfacing.`;

// Ms: the recall-biased verification rules.
const plausibleByDefault = `**PLAUSIBLE by default** — do not refute a candidate for being "speculative" or
"depends on runtime state" when the state is realistic: concurrency races,
nil/undefined on a rare-but-reachable path (error handler, cold cache, missing
optional field), falsy-zero treated as missing, off-by-one on a boundary the
code does not exclude, retry storms / partial failures, regex/allowlist that
lost an anchor. These are PLAUSIBLE.

**REFUTED** only when constructible from the code: factually wrong (quote the
actual line); provably impossible (type/constant/invariant — show it); already
handled in this diff (cite the guard); or pure style with no observable effect.`;

// $s: 1-vote, recall-biased verify recipe.
const verifyRecall = `## Phase 2 — Verify (1-vote, recall-biased)

Dedup near-duplicates (same defect, same location, same reason → keep one). For
each remaining candidate, run **one verifier** via the subagent tool:
give it the diff, the relevant file(s), and the candidate; it returns exactly
one of **CONFIRMED / PLAUSIBLE / REFUTED**.

${plausibleByDefault}

Keep **CONFIRMED and PLAUSIBLE**. Drop REFUTED.
`;

// Ks() dispatch: which cell runs which topology. `tag` is the cell's own header
// line, so the prompt names the cell the table actually selected.
const PLAN = {
  // `low` names which low-effort builder this cell uses: to, oo, or ho. They
  // differ only in their output sentence and floor (chunk-00828.js:1552, :1589,
  // :1795).
  low: { kind: "single", low: "to", tag: "low effort → 1 diff pass → no verify", cap: 4, skipTests: true, floor: null },
  "low-sonnet5": {
    kind: "single",
    low: "oo",
    tag: "low effort → 1 diff pass → no verify → ≥min(files,4) findings",
    cap: 4,
    skipTests: true,
    floor: 4,
  },
  "o48-low-v1": { kind: "single", low: "ho", tag: "low effort → 1 diff pass → no verify", cap: 8, skipTests: false, floor: 4 },
  "o5-bmin": { kind: "minimal", tag: "minimal prompt → single careful diff pass", cap: 15 },
  "o48-med-v1": {
    kind: "inline",
    tag: "medium effort → 8 inline angles → dedup (no verify)",
    angles: sharedAngles,
    perAngle: 6,
    leadIn: leadInCorrectness,
    sweep: false,
    cap: 8,
  },
  "o48-high-v1": {
    kind: "inline",
    tag: "high effort → 8 inline angles → dedup (no verify)",
    angles: sharedAngles,
    perAngle: 6,
    leadIn: leadInHigh,
    sweep: false,
    cap: 10,
  },
  "o48-xhigh-v1": {
    kind: "inline",
    tag: "xhigh effort → 10 inline angles → dedup (no verify) → sweep",
    angles: maxAngles,
    perAngle: 8,
    leadIn: leadInXhigh,
    sweep: true,
    cap: 15,
  },
  medium: {
    kind: "fanout",
    tag: "medium effort → 3+5 angles × 6 candidates → 1-vote verify",
    angles: sharedAngles,
    perAngle: 6,
    leadIn: leadInPrecision,
    verify: verifyThreeState,
    recall: false,
    sweep: false,
    cap: 8,
  },
  high: {
    kind: "fanout",
    tag: "high effort → 3+5 angles × 6 candidates → 1-vote verify (recall-biased)",
    angles: sharedAngles,
    perAngle: 6,
    leadIn: leadInHigh,
    verify: verifyRecall,
    recall: false,
    sweep: false,
    cap: 10,
  },
  xhigh: {
    kind: "fanout",
    tag: "xhigh effort → 5+5 angles × 8 candidates → 1-vote verify → sweep",
    angles: maxAngles,
    perAngle: 8,
    leadIn: leadInXhigh,
    verify: verifyThreeState,
    recall: true,
    sweep: true,
    cap: 15,
  },
  max: {
    kind: "fanout",
    tag: "max effort → 5+5 angles × 8 candidates → 1-vote verify → sweep",
    angles: maxAngles,
    perAngle: 8,
    leadIn: leadInMax,
    verify: verifyThreeState,
    recall: true,
    sweep: true,
    cap: 15,
  },
};

export function planFor(cell) {
  return PLAN[cell] ?? PLAN["o48-high-v1"];
}

const planForEffort = (cell, effort) => planFor(cell ?? cellFor(effort));

const shapeOf = count =>
  count === 10
    ? "5 correctness angles + 3 cleanup angles + 1 altitude angle + 1 conventions angle"
    : "3 correctness angles + 3 cleanup angles + 1 altitude angle + 1 conventions angle";

// mo / fo / go / Bs: the single-context cells — every angle runs in THIS pass,
// no verify. Sentence for sentence upstream's mo and Bs.
function inlineAnglesPrompt(plan, stated, scope = phase0, output = reportContract) {
  const count = plan.angles.length;
  const perAngle = plan.perAngle;
  const phase3 = plan.sweep
    ? `## Phase 3 — Sweep for gaps

Take one more pass (same context — no subagent) as a fresh reviewer who has the deduplicated list. Re-read
the diff and enclosing functions looking ONLY for defects not already listed.
Do not re-derive or re-confirm anything already there — the job is gaps. Focus
on what the first pass tends to miss: ${sweepFocus}

Surface **up to 8 additional candidates**, each naming a defect not already on
the list. If nothing new, return nothing from this phase — do not pad.

`
    : "";
  const candidates = count === 10
    ? `surfaces **up to ${perAngle} candidate findings**. Do NOT let one angle's conclusions
suppress another's — if two angles flag the same line for different reasons,
record both.`
    : `surfaces **up to ${perAngle} candidate findings** with \`file\`, \`line\`, a one-line
\`summary\`, and a concrete \`failure_scenario\`.`;
  return `\`${plan.tag} → ${H(stated)}\`

${plan.leadIn}

${scope}
## Phase 1 — Find candidates (${shapeOf(count)}, up to ${perAngle} each)

Run **${count} independent finder angles** in sequence yourself, in THIS context — do NOT spawn subagents for them. Each
${candidates}

${plan.angles.map(item => item.text).join("\n")}
${le}\n${plan.sweep ? "" : candidateRulesInline + "\n\n"}## Phase 2 — Dedup only (no verify)

Pool all candidates. Dedup near-duplicates only (same defect, same location, same reason → keep one). Do NOT run verifiers; do NOT re-judge. Sort by severity.${plan.sweep ? " Do NOT drop on uncertainty." : ""}

${phase3}${withFloor(output(stated), stated, plan.cap)}`;
}

// to / oo / ho: one careful pass over the diff, hunk-only, no verify.
const hunkFindings = `Flag runtime-correctness bugs visible from the hunk alone: inverted/wrong
condition, off-by-one, null/undefined deref where adjacent lines show the value
can be absent, removed guard, falsy-zero check, missing \`await\`,
wrong-variable copy-paste, error swallowed in a catch that should propagate.
Also flag — still from the hunk alone — new code that duplicates an existing
helper visible in the diff context, and dead code the diff leaves behind.

Do **not** flag style, naming, perf, missing tests, or anything outside the
hunk.
`;

const skipTestHunks = ` Skip test/fixture
hunks (\`test/\`, \`spec/\`, \`__tests__/\`, \`*_test.*\`, \`*.test.*\`,
\`fixtures/\`, \`testdata/\`) — test-file changes are not reviewed at this level.`;

// The read instruction, used only when the caller has no captured diff to hand
// over; `gather` supplies pi's version of the same sentence.
const gatherDiff = `One tool call: read the unified diff (\`git diff @{upstream}...HEAD; git diff HEAD\`
to cover both committed and uncommitted changes, or \`git diff main...HEAD\` /
the target passed as an argument).`;

const hunkEntry = `each entry has
\`file\`, \`line\`, \`summary\`, \`short_summary\` (≤60 characters), and
\`failure_scenario\`.`;

function singlePassOutput(variant, stated, typed) {
  const s = stated === "all" ? 4 : Math.min(4, stated);
  if (variant === "oo")
    return typed
      ? `Target **min(files_changed, 4) findings**, most-severe first, reported
in one report_findings call with \`{level, findings}\` — each
entry has \`file\`, \`line\`, \`summary\`, \`short_summary\` (≤60 characters),
and \`failure_scenario\`. If you have fewer, do one more pass focused on the
largest changed file and on any **removed** code blocks. Call it with an
empty findings array only if the diff is trivially correct after that pass.
Do not also print the findings as text.
`
      : `Target **min(files_changed, 4) findings**, most-severe first, one
line each: \`path/to/file.ext:123 — what's wrong and the concrete failure\`.
If you have fewer, do one more pass focused on the largest changed file
and on any **removed** code blocks. Output \`(none)\` only if the diff is
trivially correct after that pass.
`;
  if (variant === "ho")
    return typed
      ? `Report ${ye(stated)}, most-severe first, in one
report_findings call with \`{level, findings}\` — ${hunkEntry}
Target at least min(files_changed, ${s}) findings — if you see fewer, widen to other hunks in the same diff before stopping. If fewer than ${s} genuine findings exist, report what you have. Do not also print the findings as text.
`
      : `Output ${ye(stated)}, most-severe first, one line each:
\`path/to/file.ext:123 — what's wrong and the concrete failure\`.
Target at least min(files_changed, ${s}) findings — if you see fewer, widen to other hunks in the same diff before stopping. If fewer than ${s} genuine findings exist, emit what you have.
`;
  return typed
    ? `Report ${ye(stated)}, most-severe first, in one
report_findings call with \`{level, findings}\` — ${hunkEntry} If nothing qualifies, call it with an empty findings
array. Do not also print the findings as text.
`
    : `Output ${ye(stated)}, most-severe first, one line each:
\`path/to/file.ext:123 — what's wrong and the concrete failure\`. If nothing
qualifies, output exactly \`(none)\`. Do not call the
report_findings tool even if it is available.
`;
}

function singlePassPrompt(plan, stated, typed = true, gather) {
  const variant = plan.low ?? "to";
  const header = variant === "oo" ? plan.tag : plan.tag + " → " + H(stated);
  return `\`${header}\`

## Turn 1 — read

${gather ?? gatherDiff}${plan.skipTests ? skipTestHunks + "\n" : " "}No subagents, no full-file reads.

## Turn 2 — findings

${hunkFindings}
${singlePassOutput(variant, stated, typed)}`;
}

// tt: the minimal single-pass recipe.
const ttGather = `Run \`git diff @{upstream}...HEAD\` (or \`git diff main...HEAD\` / \`git diff HEAD~1\`
if there's no upstream) to get the unified diff under review. If there are
uncommitted changes, or the range diff is empty, also run \`git diff HEAD\` and
include the working-tree changes in scope — the review often runs before the
commit. If a PR number, branch name, or file path was passed as an argument,
review that target instead. Treat this diff as the review scope.`;

function minimalPrompt(plan, stated, scope = ttGather, canReport = true) {
  const cap = stated === "all" ? "every finding" : `at most ${stated} ${findingsWord(stated)}`;
  const submit = canReport
    ? `submit ${cap} via the report_findings tool, filling its fields as defined — for each: the file path and start line, a severity, and a comment that states the issue and the concrete scenario in which the code misbehaves.`
    : `state ${cap} in your final reply, one line each as \`file:line — summary\`; the report_findings tool is not available in this run.`;
  return `\`${plan.tag} → ${H(stated)}\`

You are reviewing a pull request for real bugs. ${scope}

Review the diff as a careful senior engineer would: read every hunk, open the surrounding files for context as needed (Read, Grep, git log/blame/show), and hunt for correctness issues — wrong or inverted conditions, off-by-one, null/undefined dereference, missing \`await\`, dropped error handling, removed guards or validations, broken callers of changed functions, races. Prefer real failure modes over style; every finding needs a concrete scenario in which the code misbehaves.

When you are done, ${submit} Quality over quantity: include everything you genuinely believe is a real issue, and nothing you don't.
${canReport ? `
After the tool call, also restate the findings in your final reply — one line each, \`file:line — summary\` — so they stay visible in sessions that do not render tool output.
` : ""}`;
}

// et(): what a cell runs when the delegation tool is missing — one inline pass.
function inlineFallback(plan, effort, stated, scope, output) {
  const count = plan.angles.length;
  const sweepText = plan.sweep
    ? `
## Phase 3 — Sweep for gaps

Take one more pass yourself (same context, no subagent) as a fresh reviewer
who has the deduplicated list. Re-read the diff and enclosing functions
looking ONLY for defects not already listed: ${sweepFocus}
`
    : "";
  return `\`${effort} effort → subagent tool unavailable → single-pass inline → ${H(stated)}\`

${plan.leadIn}

${Fs}
${scope}## Phase 1 — Find candidates (${count} angles, single pass)

Work through **${count} angles** yourself, in sequence, in this same
context — do not spawn subagents. Each surfaces candidate findings with
\`file\`, \`line\`, a one-line \`summary\`, and a concrete \`failure_scenario\`.

${plan.angles.map(item => item.text).join("\n")}
${le}
## Phase 2 — Dedup and self-check (no subagent verify)

Dedup near-duplicates (same defect, same location, same reason → keep one).
Re-check each remaining candidate yourself against the diff before keeping it.
${sweepText}
${output(stated)}${js}`;
}

// The normal slash command gives Pi's foreground agent the whole recipe.
// Native tool calls then appear in the transcript as the review runs.
export function foregroundReview(cell, limit, { subagents, typed, captured = false, canReport = true, gather }) {
  const plan = planFor(cell);
  const scope = gather ?? (captured ? phase0 : "## Phase 0 — Gather the diff\n\nRun `git diff @{upstream}...HEAD` (or `git diff main...HEAD` / `git diff HEAD~1`\nif there's no upstream) to get the unified diff under review. If there are\nuncommitted changes, or the range diff is empty, also run `git diff HEAD` and\ninclude the working-tree changes in scope — the review often runs before the\ncommit. If a PR number, branch name, or file path was passed as an argument,\nreview that target instead. Treat this diff as the review scope.\n");
  const output = typed ? reportContract : jsonContract;
  if (plan.kind === "single") return singlePassPrompt(plan, limit, typed, gather);
  if (plan.kind === "minimal") return minimalPrompt(plan, limit, gather ?? ttGather, canReport);
  if (plan.kind === "inline") return inlineAnglesPrompt(plan, limit, scope, output);
  if (!subagents) return inlineFallback(plan, cell, limit, scope, output);

  const count = plan.angles.length;
  const candidates = plan.perAngle === 8
    ? `Each
surfaces **up to 8 candidate findings**. Do NOT let one angle's conclusions
suppress another's — if two angles flag the same line for different reasons,
record both. ${Qe}`
    : `Each
surfaces **up to ${plan.perAngle} candidate findings** with \`file\`, \`line\`, a one-line
\`summary\`, and a concrete \`failure_scenario\`. ${Qe}`;
  const recall = plan.sweep && plan.recall
    ? `This is recall mode — a single non-REFUTED vote carries the finding. Do NOT
drop on uncertainty.

${sweep}
`
    : "";
  return `\`${plan.tag} → ${H(limit)}\`

${plan.leadIn}

${scope}
## Phase 1 — Find candidates (${shapeOf(count)}, up to ${plan.perAngle} each)

Run **${count} independent finder angles** via the subagent tool. ${candidates}

${plan.angles.map(item => item.text).join("\n")}
${le}
${plan.sweep ? "" : candidateRules + "\n\n"}${plan.verify}
${recall}${output(limit)}`;
}

// no / io / ro: one finder stage per angle. The prompt is upstream text only:
// `le`, `candidateRules` and the output contract are upstream verbatim, and the
// angle assignment is upstream's own angle body — upstream never writes a
// per-finder prompt, because it spawns each finder with the angle text.
function finderPrompt(item, plan) {
  return `\`${plan.tag}\`

${plan.leadIn}

${phase0}
${item.text}
${le}
${candidateRules}

${reportContract(plan.perAngle)}`;
}

// The verifier gets the verdict doctrine without the orchestration around it.
// Upstream has no verifier prompt (the spawn sentence in `Xt`/`$s` is written to
// the orchestrator), so this is `Ds` (`Ms` for the recall cell) plus the
// candidate and one line naming the reply shape the stage protocol needs.
const recallBiased = plan => plan.verify === verifyRecall;

function verifyPrompt(finding, plan) {
  const biased = recallBiased(plan);
  const doctrine = biased ? plausibleByDefault : verdictDefs;
  const recall = plan.recall ? "\n\nDo NOT drop on uncertainty." : "";
  return `${doctrine}${recall}

Candidate:
${JSON.stringify(finding)}

Return one JSON object with \`verdict\` (CONFIRMED, PLAUSIBLE or REFUTED) and \`reason\`.`;
}

// The sweep stage is one finder: the prompt is `Us` verbatim, then the contract
// and the verified list it must not repeat.
function sweepPrompt(verified) {
  return `${sweep}

${reportContract(8)}

Previous candidates:
${JSON.stringify(verified)}`;
}

// A user cancellation is not a stage failure: it must keep propagating.
function makeAttempt(isAborted) {
  return async run => {
    try {
      return { ok: true, value: await run() };
    } catch (error) {
      if (isAborted()) throw error;
      return { ok: false, reason: error?.message ?? String(error), text: error?.lastText ?? "" };
    }
  };
}

// One failing stage loses its own angle, never the other stages' results.
async function parallel(items, action, attempt) {
  const values = new Array(items.length);
  const failures = [];
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const index = next++;
      const result = await attempt(() => action(items[index], index));
      if (result.ok) values[index] = result.value;
      else failures.push({ index, reason: result.reason, text: result.text });
    }
  };
  await Promise.all(Array.from({ length: Math.min(10, items.length) }, run));
  return { values, failures };
}

async function deduplicate(items, ask, coverage, attempt, biased = false) {
  if (items.length < 2) return items;
  // Unlike an angle finder, the sweep can discover any kind of issue. Resolve
  // a specific sweep slug in the existing dedup pass before enforcing the cap.
  const unresolved = items.flatMap((item, index) => item.rank === undefined ? [index] : []);
  const format = unresolved.length
    ? 'Return {"groups":[[index,...],...],"categories":{"index":"broad category",...}}. Classify each of these indices by the actual finding: ' +
      unresolved.join(", ") + ". Use one of " + Object.keys(CATEGORY_RANK).join(", ") + "."
    : "Return a JSON array of groups of zero-based indices.";
  // Xt's dedup rule for the 3-state cells, $s's for the recall-biased one.
  const rule = biased
    ? "Dedup near-duplicates (same defect, same location, same reason → keep one)."
    : "Dedup candidates that point at the same line/mechanism, keeping the one with the most concrete failure scenario.";
  const prompt = rule + " " + format +
    // Upstream's ordering clause (`le`), reused rather than restated.
    " Order groups most severe first. " + outranks + " Cover each index exactly once. Put the best-supported description first in each group.\n" +
    JSON.stringify(items.map(item => item.finding));
  const result = await attempt(() => ask("Deduplicate", prompt, value => {
    const groups = groupsFrom(value, items.length);
    if (!groups || !unresolved.every(index => Object.hasOwn(CATEGORY_RANK, value?.categories?.[index]))) return;
    return groups.map(group => {
      const finding = items[group[0]].finding;
      const votes = group.map(index => items[index].verifiedVerdict);
      const verdict = votes.includes("confirmed") ? "confirmed" : votes.find(Boolean);
      const rank = Math.min(...group.map(index => items[index].rank ?? CATEGORY_RANK[value.categories[index]]));
      return { finding: verdict ? { ...finding, verdict } : finding, rank };
    });
  }));
  if (!result.ok) {
    coverage.failedStages.push("Deduplicate: " + result.reason);
    coverage.deduplicated = false;
    return items;
  }
  return result.value;
}

// Structured cleanup requests use the same four angles as /simplify.
async function runSimplify({ limit }, ask, attempt, coverage) {
  const batches = await parallel(simplifyAngles, item => {
    // The child gets the diff and one angle, exactly as upstream's Launch
    // paragraph hands them out; the shape sentence is upstream's `cleanupReturn`.
    const prompt = [phase0, item.text, cleanupReturn, reportContract(8)];
    return ask("Finder: " + item.name, prompt.join("\n\n"), acceptFindings);
  }, attempt);
  for (const failure of batches.failures) {
    coverage.failedStages.push("Finder: " + simplifyAngles[failure.index].name + " — " + failure.reason);
  }
  const candidates = batches.values
    .flatMap((batch, index) => batch.map(finding => candidate(finding, simplifyAngles[index].category)));
  if (candidates.length === 0) {
    coverage.narrative = batches.failures.map(failure => failure.text).filter(Boolean).join("\n\n").slice(0, 4000);
    return { findings: [], coverage };
  }
  return { findings: finalFindings(await deduplicate(candidates, ask, coverage, attempt), limit), coverage };
}

const cleanupAngleText = simplifyAngles.map(item => item.text).join("\n");

// Upstream /simplify: `dr` (fan-out) and `cr` (single pass), chunk-00828.js:4183
// and :4213, with `${gt}` -> `subagent` and `${q}` -> `phase0` (the diff is
// already in the task as `Patch`). The target prefix is upstream's own
// `Review target: \`${s}\`` from the command's getPromptForCommand.
const simplifyFanout = `\`/simplify → 4 cleanup agents in parallel → apply the fixes\`

You are improving the quality of the changed code, not hunting for bugs. Review
it for reuse, simplification, efficiency, and altitude issues, then fix what you
find. Do not look for correctness bugs — that is what \`/code-review\` is for.

${phase0}
## Phase 1 — Review (4 cleanup agents in parallel)

Launch **4 independent review agents** via the subagent tool, all in a
single message so they run concurrently. Pass each agent the diff and one of
the four angles below. ${cleanupReturn}

${cleanupAngleText}
## Phase 2 — Apply the fixes

Wait for all four agents to complete, dedup findings that point at the same
line or mechanism, and fix each remaining one directly. Skip any finding whose
fix would change intended behavior, require changes well outside the reviewed
diff, or that you judge to be a false positive — note the skip rather than
arguing with it. Finish with a brief summary of what was fixed and what was
skipped (or confirm the code was already clean).
`;

const simplifyInline = `\`/simplify → subagent tool unavailable → single-pass inline cleanup → apply the fixes\`

You are improving the quality of the changed code, not hunting for bugs. Review
it for reuse, simplification, efficiency, and altitude issues, then fix what you
find. Do not look for correctness bugs — that is what \`/code-review\` is for.

The subagent tool isn't available in this context, so the usual
4-agent fan-out can't run. Work through all four angles below yourself, in
this same context, in one pass — do not skip an angle for lack of fan-out.

${phase0}
## Phase 1 — Review (4 cleanup angles, single pass)

Review the diff against each angle below in turn. For each, note findings with
\`file\`, \`line\`, a one-line \`summary\`, and the concrete cost (what is
duplicated, wasted, or harder to maintain).

${cleanupAngleText}
## Phase 2 — Apply the fixes

Dedup findings that point at the same line or mechanism, and fix each
remaining one directly. Skip any finding whose fix would change intended
behavior, require changes well outside the reviewed diff, or that you judge to
be a false positive — note the skip rather than arguing with it. Finish with a
brief summary of what was fixed and what was skipped (or confirm the code was
already clean). State clearly in your summary that this was a single-pass
review done without the subagent tool, not the full 4-agent
fan-out, so whoever reads it isn't misled about what actually ran.
`;

export function simplifyReview(target, subagents) {
  return (target ? "Review target: \`" + target + "\`\n\n" : "") + (subagents ? simplifyFanout : simplifyInline);
}

// The single-context review a caller falls back to when it cannot run stages at
// all. It is not a rewritten recipe: it is the same cell builders the stages
// use, asked as one prompt with no report tool.
export function inlineReview({ operation, effort, target, limit, cell }) {
  if (operation === "simplify") return simplifyReview(target, false);
  const plan = planForEffort(cell, effort ?? "high");
  // Upstream's builders carry the cap as a parameter default (`to = (e, n = 4)`,
  // `ho = (e, n = 8)`, `tt = (e = 15)`); the pi cell table carries the same
  // numbers, so an omitted limit falls back to the cell's cap instead of NaN.
  const stated = statedOf(limit ?? plan.cap);
  const targetLine = target ? "Review target: " + JSON.stringify(target) + ".\n\n" : "";
  if (plan.kind === "single") return singlePassPrompt(plan, stated, false, targetLine + gatherDiff);
  if (plan.kind === "minimal") return minimalPrompt(plan, stated, targetLine + ttGather, false);
  if (plan.kind === "inline") return inlineAnglesPrompt(plan, stated, targetLine + phase0, jsonContract);
  return inlineFallback(plan, effort ?? "high", stated, targetLine + phase0, jsonContract);
}

export function inlineContract(limit) {
  return jsonContract(statedOf(limit ?? MAX_FINDINGS));
}

export async function runWorkflow({ operation, effort, limit, cell }, ask, isAborted = () => false) {
  const attempt = makeAttempt(isAborted);
  const coverage = { failedStages: [], deduplicated: true, narrative: "" };
  if (operation === "simplify") return runSimplify({ limit }, ask, attempt, coverage);
  const plan = planForEffort(cell, effort);

  // to / oo / ho / tt: one stage, no fan-out, no verify.
  if (plan.kind === "single" || plan.kind === "minimal") {
    const stage = plan.kind === "minimal" ? "Review" : "Review pass";
    const prompt = plan.kind === "minimal" ? minimalPrompt(plan, statedOf(limit)) : singlePassPrompt(plan, statedOf(limit));
    const result = await attempt(() => ask(stage, prompt, acceptFindings));
    if (!result.ok) {
      coverage.failedStages.push(result.reason);
      coverage.narrative = result.text.slice(0, 4000);
      return { findings: [], coverage };
    }
    return { findings: singleContextFindings(result.value, limit), coverage };
  }

  // fo / go / yo: every angle in one context, dedup only.
  if (plan.kind === "inline") {
    const result = await attempt(() => ask("Review", inlineAnglesPrompt(plan, statedOf(limit)), acceptFindings));
    if (!result.ok) {
      coverage.failedStages.push(result.reason);
      coverage.narrative = result.text.slice(0, 4000);
      return { findings: [], coverage };
    }
    return { findings: singleContextFindings(result.value, limit), coverage };
  }

  const angles = plan.angles;
  const batches = await parallel(angles, item => ask("Finder: " + item.name, finderPrompt(item, plan), acceptFindings), attempt);
  for (const failure of batches.failures) {
    coverage.failedStages.push("Finder: " + (angles[failure.index]?.name ?? failure.index) + " — " + failure.reason);
  }
  // Keep the finder's broad angle alongside a more specific public label.
  const candidates = batches.values
    .flatMap((batch, index) => batch.slice(0, plan.perAngle).map(finding => candidate(finding, angles[index].category)));
  if (candidates.length === 0) {
    coverage.narrative = batches.failures.map(failure => failure.text).filter(Boolean).join("\n\n").slice(0, 4000);
  }
  const pool = await deduplicate(candidates, ask, coverage, attempt, recallBiased(plan));

  const verify = await parallel(pool, ({ finding }) => ask("Verify: " + finding.file + ":" + (finding.line ?? "?"), verifyPrompt(finding, plan), verdictFrom), attempt);
  const verified = pool.map(({ finding, rank }, index) => {
    const vote = verify.values[index];
    if (!vote) {
      const failure = verify.failures.find(item => item.index === index);
      // Upstream reports only CONFIRMED | PLAUSIBLE rows, so an unverified finding
      // is reported as PLAUSIBLE and its reason stays in the coverage.
      coverage.failedStages.push("Verify: " + finding.file + ":" + (finding.line ?? "?") + " — " + (failure?.reason ?? "no result"));
      return { finding: { ...finding, verdict: "plausible" }, rank, verifiedVerdict: "plausible" };
    }
    return { finding: { ...finding, verdict: vote.verdict }, rank, verifiedVerdict: vote.verdict };
  });
  const kept = verified.filter(item => item.finding.verdict !== "refuted");
  if (!plan.sweep) return { findings: finalFindings(kept, limit), coverage };

  const swept = await attempt(() => ask("Gap sweep", sweepPrompt(verified.map(item => item.finding)), acceptFindings));
  if (!swept.ok) coverage.failedStages.push("Gap sweep: " + swept.reason);
  const extra = swept.ok ? swept.value ?? [] : [];
  const combined = extra.length
    ? await deduplicate([...kept, ...extra.slice(0, 8).map(finding => candidate(finding))], ask, coverage, attempt, recallBiased(plan))
    : kept;
  return { findings: finalFindings(combined, limit), coverage };
}
