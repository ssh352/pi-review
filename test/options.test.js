import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseReview, reviewSettings, thinkingNotice } from "../src/options.js";

test("local effort, aliases and unavailable cloud review follow the command routing", () => {
  for (const level of ["low", "medium", "high", "xhigh", "max"]) {
    assert.equal(parseReview(level + " --fix src/a.ts").effort, level);
  }
  assert.equal(parseReview("ULTRA --post").ultra, true);
  assert.match(parseReview("ultra --post").notices.join(" "), /local max/);
  assert.equal(parseReview("--fix HIGH #42").effort, "high");
  assert.equal(parseReview("--fix HIGH #42").target, "42");
  assert.equal(parseReview("MED --fix #42").effort, "medium");
  assert.equal(parseReview("src med").target, "src med");
  assert.equal(parseReview("-- med").target, "med");
  assert.equal(parseReview("-- med").effort, undefined);
  assert.equal(parseReview("--nope").target, "--nope");
});

test("--max-findings takes all, default, or a positive integer", () => {
  assert.equal(parseReview("--max-findings 5").limit, 5);
  assert.equal(parseReview("--max-findings=all").limit, "all");
  assert.equal(parseReview("--max-findings default").limit, "default");
  assert.equal(parseReview("--max-findings = 05").limit, 5);
  assert.equal(parseReview("--max-findings 0").limit, undefined);
  assert.match(parseReview("--max-findings --fix").notices[0], /Ignoring/);
  assert.equal(parseReview("--max-findings --fix").fix, true);
  assert.deepEqual(parseReview("--max-findings bad --max-findings 3").notices, []);
  assert.equal(parseReview("--max-findings 3 --max-findings bad").limit, undefined);
});

// Upstream warns with `ei` on the raw token (chunk-00828.js:2189-2190), so a
// level-shaped word that is not a level is a target plus a notice, and a
// decorated level stays silent.
test("an unrecognized effort warns about the raw token", () => {
  assert.match(parseReview("lowrisk").notices[0], /Unrecognized effort lowrisk/);
  assert.equal(parseReview("lowrisk").target, "lowrisk");
  assert.match(parseReview("maxpreps src/a.js").notices[0], /Unrecognized effort maxpreps/);
  assert.deepEqual(parseReview("low-custom").notices, []);
  assert.equal(parseReview("low-custom").target, "low-custom");
  assert.deepEqual(parseReview("`max`").notices, []);
  assert.equal(parseReview("`max`").target, "max");
  assert.equal(parseReview("`max`").effort, undefined);
});

test("reviewSettings leaves the limit to the selected cell", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-options-"));
  const settings = await reviewSettings(dir, parseReview(""));
  assert.equal(settings.effort, "medium");
  assert.equal((await reviewSettings(dir, parseReview(""), "xhigh")).effort, "xhigh");
  // Undefined, so the tool applies capFor(cellFor(effort)) instead of a
  // hard-coded 15/10.
  assert.equal(settings.limit, undefined);
  assert.equal((await reviewSettings(dir, parseReview("max --max-findings 3"))).limit, 3);
  await reviewSettings(dir, parseReview("low"));
  assert.equal((await reviewSettings(dir, parseReview("ultra"))).effort, "max");
  assert.equal((await reviewSettings(dir, parseReview(""))).effort, "low");
  await reviewSettings(dir, parseReview("med"));
  assert.equal((await reviewSettings(dir, parseReview(""))).effort, "medium");
});

// Pi clamps at the provider boundary (pi-ai clampThinkingLevel) while the recipe
// and the reviewer transcript keep the requested level, so the mismatch is
// reported rather than silently paid for.
test("an effort the model cannot think at is reported, not rewritten", () => {
  const sparse = { reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" } };
  assert.equal(thinkingNotice(sparse, "high"), undefined);
  assert.match(thinkingNotice(sparse, "medium"), /does not support medium thinking.*runs at high/);
  assert.match(thinkingNotice(sparse, "xhigh"), /runs at max/);
  const qwen = { reasoning: true, thinkingLevelMap: { off: "none", minimal: null, low: "low", medium: "medium", high: null, xhigh: "xhigh", max: null } };
  assert.match(thinkingNotice(qwen, "max"), /does not support max thinking.*runs at xhigh/);
  // xhigh and max need an explicit map entry, so a plain reasoning model loses them.
  assert.match(thinkingNotice({ reasoning: true }, "max"), /runs at high/);
  assert.equal(thinkingNotice({ reasoning: true }, "medium"), undefined);
  assert.match(thinkingNotice({ reasoning: false }, "high"), /has no reasoning.*runs without thinking/);
  assert.equal(thinkingNotice(undefined, "high"), undefined);
});
