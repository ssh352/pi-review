import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const extension = fileURLToPath(new URL("../index.js", import.meta.url));
const model = "deepseekv4.1-flash";
const finding = { file: "review.txt", line: 1, summary: "Validation is disabled.", failure_scenario: "The default skips validation." };
const report = JSON.stringify([finding]);
const call = (name, args) => ({ type: "function_call", name, arguments: JSON.stringify(args) });
// A finder stage gets exactly one upstream angle; the orchestrator prompt carries all ten.
const isFinderMessage = text => (text.match(/^### /gm) || []).length === 1;

function respond(res, number, reply, truncated = false) {
  const id = "resp_" + number;
  const output = typeof reply === "string"
    ? [{ id: "msg_" + number, type: "message", role: "assistant", status: "completed",
        content: [{ type: "output_text", text: reply, annotations: [] }] }]
    : reply.map((item, i) => ({ id: "fc_" + number + "_" + i, call_id: "call_" + number + "_" + i, status: "completed", ...item }));
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const emit = event => res.write("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n");
  emit({ type: "response.created", response: { id, model, status: "in_progress", output: [] } });
  for (const [i, item] of output.entries()) {
    emit({ type: "response.output_item.added", output_index: i, item: { ...item, status: "in_progress",
      ...(item.type === "message" ? { content: [] } : { arguments: "" }) } });
    emit({ type: "response.output_item.done", output_index: i, item });
  }
  emit({ type: truncated ? "response.incomplete" : "response.completed", response: { id, model, status: truncated ? "incomplete" : "completed", output,
    ...(truncated ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
    usage: { input_tokens: 12, output_tokens: 3, total_tokens: 15 } } });
  res.end();
}

test("DeepSeek review selection on the Pi Responses transport", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-responses-"));
  const agentDir = join(dir, "agent");
  const calls = [];
  let active = 0, peak = 0;
  let cancelFinders = false;
  const cancelFile = join(dir, "cancel-active-review");
  let recoverySteps = [];
  let checkSweepRanking = false;
  let sentFinderCandidate = false;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const tools = body.tools.map(tool => tool.name);
    const user = body.input.filter(entry => entry.role === "user").map(entry =>
      Array.isArray(entry.content) ? entry.content.map(part => part.text).join("") : entry.content).join("\n");
    const used = body.input.filter(entry => entry.type === "function_call").map(entry => entry.name);
    const number = calls.push({ body, tools, used, user, path: req.url });
    const step = recoverySteps.shift();
    if (step === "503" || typeof step === "object") {
      res.writeHead(step.status ?? 503, { "Content-Type": "application/json", ...step.headers });
      return res.end(JSON.stringify({ error: { message: step.message ?? "Temporarily unavailable" } }));
    }
    if (step === "length") return respond(res, number, '[{"file":"review.txt",', true);
    if (step === "read") return respond(res, number, [call("read", { path: "review.txt" })]);
    let reply = report;
    if (/Target: (?:@review\.txt|review\.txt nested\/check\.txt)\n/.test(user) && tools.includes("read_review_diff")) {
      if (!used.includes("read_review_diff")) {
        const files = user.includes("Target: @review.txt") ? ["review.txt"] : ["review.txt", "nested/check.txt"];
        reply = files.map(target => call("read_review_diff", { target }));
      }
    } else if (user.includes("Target: nested/check.txt") && tools.includes("read_review_diff")) {
      if (!used.includes("read")) {
        const context = [body.instructions, ...body.input.filter(entry => ["developer", "system"].includes(entry.role))
          .map(entry => Array.isArray(entry.content) ? entry.content.map(p => p.text).join("") : entry.content)].join("\n");
        const location = /Pi agent directory for conventions checks is ("[^"\n]+")/.exec(context);
        const dirs = location ? [JSON.parse(location[1]), ".", "nested"] : [];
        reply = dirs.flatMap(path => ["AGENTS.md", "AGENTS.override.md"].map(name => call("read", { path: join(path, name) })));
        if (!reply.length) reply = "Missing rule directory";
      } else reply = "[]";
    } else if (user.startsWith("Run the direct sweep fixture")) {
      reply = used.includes("pi_review_changes") ? "Done." :
        [call("pi_review_changes", { operation: "review", target: "review.txt", effort: "max", limit: 1 })];
    } else if (isFinderMessage(user)) {
      const rows = checkSweepRanking && !sentFinderCandidate ? [{ ...finding, category: "correctness" }] : [];
      if (rows.length) sentFinderCandidate = true;
      reply = used.includes("report_findings") ? "[]" : [call("report_findings", { findings: rows })];
    } else if (user.includes("Previous candidates:")) {
      const extra = checkSweepRanking ? { ...finding, line: 2, category: "redundant-io", summary: "A duplicate read wastes time." } : finding;
      reply = used.includes("report_findings") ? report : [call("report_findings", { findings: [extra] })];
    } else if (checkSweepRanking && user.includes("Dedup candidates that point at the same line/mechanism")) {
      reply = JSON.stringify({ groups: [[1], [0]], categories: { 1: "efficiency" } });
    } else if (checkSweepRanking && user.includes("Return one JSON object with")) {
      reply = JSON.stringify({ verdict: "CONFIRMED", reason: "Validation is disabled" });
    } else if (!tools.includes("subagent") && user.includes("[fixture ")) {
      active++;
      peak = Math.max(peak, active);
      if (cancelFinders) {
        const closed = new Promise(resolve => res.once("close", resolve));
        if (active >= 2) await writeFile(cancelFile, "");
        await closed;
        active--;
        return;
      }
      await delay(200);
      active--;
      if (!user.includes("+enabled=false")) reply = "Missing changed line.";
      else if (user.includes("[fixture verifier]")) reply = user.includes(finding.summary) ? "Verified native candidate." : "Missing candidate.";
      else if (user.includes("[fixture sweep]")) reply = user.includes("Verified native candidate.") ? "Sweep completed." : "Missing verification.";
    } else if (tools.includes("pi_review_changes")) {
      if (tools.includes("bash") && !used.includes("bash")) reply = [call("bash", { command: "git diff HEAD -- review.txt" })];
      else if (!tools.includes("bash") && !used.includes("pi_review_changes")) reply = [call("pi_review_changes", { operation: "review", target: "review.txt", format: "diff" })];
      else if (tools.includes("subagent") && !used.includes("subagent"))
        reply = [call("subagent", { agent: "reviewer", task: "Inspect review.txt. Return the findings for this [native reviewer fixture].", async: false })];
      else if (tools.includes("subagent") && used.filter(name => name === "subagent").length === 1)
        reply = [call("subagent", { workflow: "parallel", args: { tasks: [1, 2].map(i => ({ agent: "reviewer",
          task: "Read review.txt for [native parallel " + i + "]." })).concat({ agent: "custom-review", task: "[custom profile parallel]" }) }, async: false })];
      else if (tools.includes("subagent") && used.filter(name => name === "subagent").length === 2)
        reply = [call("subagent", { workflow: "./review-workflow.js", async: false })];
      else if (tools.includes("subagent") && used.filter(name => name === "subagent").length === 3)
        reply = [call("subagent", { agent: "custom-review", task: "[custom profile direct]", async: false })];
      else if (!used.includes("report_findings")) reply = [call("report_findings", { level: body.reasoning.effort, findings: [finding] })];
      else reply = "Single-pass review completed.";
    } else if (tools.includes("subagent") && body.reasoning.effort === "max") {
      const count = used.filter(name => name === "subagent").length;
      const outputs = JSON.stringify(body.input.filter(entry => entry.type === "function_call_output").map(entry => entry.output));
      if (count === 0) {
        reply = Array.from({ length: 10 }, (_, i) => {
          const label = "finder " + (i + 1);
          return call("subagent", { description: label, task: "[fixture " + label + "]" });
        });
      } else if (count === 10 && outputs.includes(finding.summary)) {
        reply = [call("subagent", { description: "verifier", task: "[fixture verifier] " + finding.summary })];
      } else if (count === 11 && outputs.includes("Verified native candidate.")) {
        reply = [call("subagent", { description: "sweep", task: "[fixture sweep] Verified native candidate." })];
      } else if (!outputs.includes("Sweep completed.")) reply = "Review team could not complete.";
    }
    respond(res, number, reply);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  await mkdir(agentDir);
  const provider = { baseUrl: "http://127.0.0.1:" + server.address().port + "/v1", api: "openai-responses", apiKey: "fixture",
    models: [{ id: model, reasoning: true, contextWindow: 128000, maxTokens: 2048,
      thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" } }] };
  await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: { fixture: provider } }));
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ retry: { maxRetries: 2, baseDelayMs: 1 } }));
  const subagent = join(dir, "test-subagent.js");
  await writeFile(subagent, 'export default pi => pi.registerTool({ name:"subagent", label:"Subagent", description:"A test subagent", parameters:{type:"object",properties:{}}, async execute() { throw Error("Unexpected outer delegation"); } });');
  const git = (...args) => exec("git", args, { cwd: dir });
  await git("init", "-b", "main");
  await writeFile(join(dir, "review.txt"), "enabled=true\n");
  await mkdir(join(dir, "nested"));
  await writeFile(join(dir, "nested/check.txt"), "old\n");
  await git("add", "review.txt", "nested/check.txt");
  await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "baseline");
  await writeFile(join(dir, "review.txt"), "enabled=false\n");
  await writeFile(join(dir, "nested/check.txt"), "new\n");
  for (const [scope, directory] of [["global", agentDir], ["root", dir], ["nested", join(dir, "nested")]]) {
    for (const name of ["AGENTS.md", "AGENTS.override.md"]) {
      await writeFile(join(directory, name), `Rule in ${scope}/${name}\n`);
    }
  }
  await mkdir(join(agentDir, "agents"));
  await writeFile(join(agentDir, "agents", "custom-review.md"),
    "---\nname: custom-review\ndescription: Independent review fixture\ntools: read\nthinking: high\n---\nReview the assigned file.");
  await writeFile(join(dir, "review-workflow.js"), `return runs.all([
    ...[1, 2].map(i => ({ key: "review-" + i, agent: "reviewer", task: "[native script " + i + "]" })),
    { key: "profile", agent: "custom-review", model: "fixture/${model}", task: "[custom profile script]" }
  ]);`);

  async function review(effort, tools, subagentExtension = subagent, prompt = "/review " + effort + " review.txt", output = "json") {
    const before = calls.length;
    const extensions = [extension].concat(subagentExtension).flatMap(path => ["-e", path]);
    const run = exec("pi", ["-p", "--mode", output, "--no-session", "--offline", "--no-extensions", "--no-skills",
      "--no-prompt-templates", "--no-context-files", "--no-mcp", ...extensions,
      "--provider", "fixture", "--model", model, "--thinking", effort === "high" ? "max" : "high",
      "--tools", tools, prompt], {
      cwd: dir, env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_REVIEW_REPORT_FINDINGS: "", PI_SUBAGENT_MAX_SPAWNS_PER_SESSION: undefined },
      timeout: 30000, maxBuffer: 2 ** 23,
    });
    run.child.stdin.end();
    const { stdout, stderr } = await run;
    const events = stdout.trim().split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line));
    const requests = calls.slice(before);
    assert.ok(requests.length);
    for (const { path, body, user, tools } of requests) {
      assert.equal(path, "/v1/responses");
      assert.equal(body.model, model);
      const custom = !tools.includes("pi_review_changes") && user.includes("[custom profile");
      const parent = user.startsWith("Run the direct sweep fixture");
      assert.equal(body.reasoning.effort, custom || parent ? "high" : effort);
    }
    return { requests, events, stdout, stderr };
  }
  for (const effort of ["high", "max"]) await t.test("a 503 after a read retries only the failed " + effort + " request", async () => {
    recoverySteps = ["read", "503"];
    const { requests, events } = await review(effort, "read,pi_review_changes");
    assert.equal(requests.length, 3);
    assert.deepEqual(requests[1].body, requests[2].body);
    assert.deepEqual(requests[2].used, ["read"]);
    assert.ok(!requests[2].tools.some(name => ["edit", "write", "bash"].includes(name)));
    const finished = events.find(e => e.type === "tool_execution_end" && e.toolName === "pi_review_changes");
    assert.deepEqual(finished.result.details.findings, [finding]);
  });
  await t.test("persistent 503s exhaust the configured retry budget in the fork", async () => {
    recoverySteps = Array(3).fill("503");
    const { requests, stdout } = await review("max", "read,pi_review_changes", subagent, "/review max review.txt", "text");
    assert.equal(requests.length, 3);
    assert.ok(requests.every(request => request.user.includes("+enabled=false")));
    assert.match(stdout, /^API Error: .*503/m);
  });
  await t.test("disabling retries leaves a transient failure at one request", async () => {
    const settings = join(agentDir, "settings.json");
    await writeFile(settings, JSON.stringify({ retry: { enabled: false } }));
    try {
      recoverySteps = ["503"];
      const { requests, stdout } = await review("high", "read,pi_review_changes", subagent, "/review high review.txt", "text");
      assert.equal(requests.length, 1);
      assert.match(stdout, /^API Error: .*503/m);
    } finally {
      await writeFile(settings, JSON.stringify({ retry: { maxRetries: 2, baseDelayMs: 1 } }));
    }
  });
  await t.test("review retries 408 and 409 and respects provider retry hints", async () => {
    recoverySteps = [{ status: 408 }, { status: 409 }];
    const { requests } = await review("high", "read,pi_review_changes");
    assert.equal(requests.length, 3);
    assert.deepEqual(requests[0].body, requests[2].body);
    recoverySteps = [{ status: 503, headers: { "x-should-retry": "false" } }];
    const rejected = await review("max", "read,pi_review_changes", subagent, "/review max", "text");
    assert.equal(rejected.requests.length, 1);
    assert.match(rejected.stdout, /^API Error: .*503/m);
    recoverySteps = [{ status: 400, headers: { "x-should-retry": "true" } }];
    assert.equal((await review("high", "read,pi_review_changes")).requests.length, 2);
  });
  await t.test("restricted reviews use the same retry policy with the selected tools", async () => {
    recoverySteps = [{ status: 408 }];
    const { requests } = await review("max", "read,bash");
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0].body, requests[1].body);
    assert.deepEqual(requests[1].tools.sort(), ["bash", "read"]);
  });
  await t.test("permanent quota errors and retry hints beyond a user delay cap stop immediately", async () => {
    recoverySteps = [{ status: 429, message: "insufficient_quota" }];
    const quota = await review("max", "read,pi_review_changes", subagent, "/review max", "text");
    assert.equal(quota.requests.length, 1);
    assert.match(quota.stdout, /insufficient_quota/);
    const settings = join(agentDir, "settings.json");
    await writeFile(settings, JSON.stringify({ retry: { maxAgentDelayMs: 25 } }));
    try {
      recoverySteps = [{ status: 503, headers: { "retry-after": "2" } }];
      const capped = await review("max", "read,pi_review_changes", subagent, "/review max", "text");
      assert.equal(capped.requests.length, 1);
      assert.match(capped.stdout, /retry delay exceeds the allowed maximum/);
    } finally {
      await writeFile(settings, JSON.stringify({ retry: { maxRetries: 2, baseDelayMs: 1 } }));
    }
  });
  for (const tools of ["read,pi_review_changes", "read,bash"]) await t.test("companion file is attached before the first request with " + tools, async () => {
    await writeFile(join(dir, "Review Notes.txt"), "EARLIER_CONTENT\nATTACHED_EVIDENCE\n");
    const { requests } = await review("max", tools, subagent, '/review max review.txt @"Review Notes.txt#L2"');
    const input = JSON.stringify(requests[0].body.input);
    assert.match(input, /ATTACHED_EVIDENCE/);
    assert.doesNotMatch(input, /EARLIER_CONTENT/);
  });
  await t.test("quoted review target and companion directory both reach the fork", async () => {
    await writeFile(join(dir, "Source File.txt"), "UNTRACKED_PRIMARY_EVIDENCE\n");
    await writeFile(join(dir, "nested/DIRECTORY_ENTRY.txt"), "DIRECTORY_FILE_CONTENT\n");
    const { requests } = await review("max", "read,bash,pi_review_changes", subagent,
      '/review max "Source File.txt" @"Review Notes.txt#L2" @nested/');
    assert.match(requests[0].user, /\+UNTRACKED_PRIMARY_EVIDENCE/);
    assert.match(requests[0].user, /ATTACHED_EVIDENCE/);
    assert.match(requests[0].user, /DIRECTORY_ENTRY.txt/);
    assert.doesNotMatch(requests[0].user, /DIRECTORY_FILE_CONTENT/);
  });
  for (const effort of ["high", "max"]) await t.test("a truncated " + effort + " review resumes in the same context", async () => {
    recoverySteps = ["length"];
    const { requests, events } = await review(effort, "read,pi_review_changes");
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0].tools, requests[1].tools);
    assert.match(requests[1].user, /Output token limit hit/);
    assert.match(requests[1].user, /\+enabled=false/);
    assert.ok(JSON.stringify(requests[1].body.input.filter(item => item.role === "assistant")).includes('review.txt'));
    const finished = events.find(e => e.type === "tool_execution_end" && e.toolName === "pi_review_changes");
    assert.deepEqual(finished.result.details.findings, [finding]);
    assert.equal(finished.result.usage.totalTokens, 30);
  });
  await t.test("three unsuccessful output-limit continuations end the fork", async () => {
    recoverySteps = Array(4).fill("length");
    const { requests, events } = await review("max", "read,pi_review_changes");
    assert.equal(requests.length, 4);
    const finished = events.find(e => e.type === "tool_execution_end" && e.toolName === "pi_review_changes");
    assert.match(finished.result.content[0].text, /API Error: .*output token limit/);
    assert.ok(!finished.isError);
    assert.equal(finished.result.details.findings, undefined);
  });
  await t.test("plain print delivers the exhausted output-limit diagnostic on stdout", async () => {
    recoverySteps = Array(4).fill("length");
    const { stdout, stderr, requests } = await review("high", "read,pi_review_changes", subagent, "/review high review.txt", "text");
    assert.equal(requests.length, 4);
    assert.match(stdout, /^API Error: .*output token limit/m);
    assert.equal(stderr, "");
  });
  await t.test("a completed tool turn restores the output-limit continuation budget", async () => {
    recoverySteps = ["length", "read", "length", "length", "length"];
    const { requests, events } = await review("high", "read,pi_review_changes");
    assert.equal(requests.length, 6);
    assert.ok(requests.at(-1).used.includes("read"));
    const finished = events.find(e => e.type === "tool_execution_end" && e.toolName === "pi_review_changes");
    assert.deepEqual(finished.result.details.findings, [finding]);
  });
  for (const target of ["@review.txt", "review.txt nested/check.txt"]) await t.test("fork resolves " + target, async () => {
    const { requests, events } = await review("high", "read,pi_review_changes", subagent, "/review high " + target);
    assert.equal(requests.length, 2);
    assert.ok(requests[0].user.includes("Target: " + target));
    const diffs = requests[1].body.input.filter(item => item.type === "function_call_output").map(item => JSON.stringify(item.output));
    assert.equal(diffs.length, target.startsWith("@") ? 1 : 2);
    assert.match(diffs[0], /\+enabled=false/);
    if (diffs.length === 2) assert.match(diffs[1], /\+new/);
    const finished = events.findLast(e => e.type === "tool_execution_end" && e.toolName === "pi_review_changes");
    assert.deepEqual(finished.result.details.findings, [finding]);
  });
  await t.test("high uses eight inline angles even when delegation is available", async () => {
    const { requests, events } = await review("high", "bash,read,subagent,pi_review_changes");
    assert.equal(requests.length, 1);
    assert.match(requests[0].user, /8 independent finder angles/);
    assert.match(requests[0].user, /Do NOT run verifiers/);
    assert.match(requests[0].user, /Target \*\*at least 5 findings/);
    assert.match(requests[0].user, /\+enabled=false/);
    const result = events.find(e => e.type === "tool_execution_end" && e.toolName === "pi_review_changes").result;
    assert.deepEqual(result.details.findings, [finding]);
  });
  await t.test("max propagates to ten concurrent finders, a verifier and a fresh sweep", async () => {
    const { requests, events } = await review("max", "bash,read,subagent,pi_review_changes");
    assert.match(requests[0].user, /10 independent finder angles/);
    assert.match(requests[0].user, /one\s+verifier\*\* via the subagent tool/);
    const children = requests.filter(r => r.user.startsWith("[fixture "));
    assert.equal(children.length, 12);
    assert.ok(peak > 1);
    for (const child of children) {
      assert.match(child.user, /\+enabled=false/);
      assert.ok(!child.tools.some(name => ["subagent", "bash", "edit", "write"].includes(name)));
    }
    const result = events.find(e => e.type === "tool_execution_end" && e.toolName === "pi_review_changes").result;
    assert.deepEqual(result.details.findings, [finding]);
    const message = events.find(e => e.type === "message_end" && e.message.toolName === "pi_review_changes").message;
    assert.equal(message.usage.totalTokens, requests.length * 15);
  });
  await t.test("max falls back to ten inline angles without the subagent tool", async () => {
    const { requests } = await review("max", "bash,read,pi_review_changes");
    assert.equal(requests.length, 1);
    const recipe = requests[0].user;
    assert.match(recipe, /Work through \*\*10 angles\*\* yourself, in sequence/);
    assert.match(recipe, /single-pass review done without\s+the subagent tool/);
    assert.match(recipe, /Take one more pass yourself/);
  });
  await t.test("a fork can read both rule files at user, root and changed-file scopes", async () => {
    const { requests } = await review("high", "read,pi_review_changes", subagent, "/review high nested/check.txt");
    assert.match(requests[0].user, /Read both files wherever they exist/);
    assert.match(requests[0].user, /more deeply nested rule wins a conflict/);
    assert.match(requests[0].user, /AGENTS\.override\.md wins a conflict with AGENTS\.md/);
    const outputs = requests.at(-1).body.input.filter(item => item.type === "function_call_output").map(item => item.output);
    assert.equal(outputs.length, 6);
    for (const scope of ["global", "root", "nested"]) for (const name of ["AGENTS.md", "AGENTS.override.md"]) {
      assert.ok(outputs.some(out => JSON.stringify(out).includes("Rule in " + scope + "/" + name)));
    }
  });
  await t.test("direct pi_review_changes returns the sweep finding after ten empty finders", async () => {
    const { requests, events } = await review("max", "read,pi_review_changes", subagent, "Run the direct sweep fixture");
    assert.equal(requests.filter(r => !r.used.length && isFinderMessage(r.user)).length, 10);
    assert.ok(requests.some(r => r.user.includes("Previous candidates:\n[]")));
    const result = events.find(e => e.type === "tool_execution_end" && e.toolName === "pi_review_changes").result;
    assert.deepEqual(result.details.findings, [{ ...finding, category: "correctness" }]);
    assert.deepEqual(JSON.parse(result.content[0].text), result.details);
  });
  await t.test("direct max classifies a sweep's specific label in the final dedup pass", async () => {
    checkSweepRanking = true;
    try {
      const { requests, events } = await review("max", "read,pi_review_changes", subagent, "Run the direct sweep fixture with two competing findings");
      assert.equal(requests.filter(r => r.user.includes("Dedup candidates that point at the same line/mechanism")).length, 1);
      const result = events.find(e => e.type === "tool_execution_end" && e.toolName === "pi_review_changes").result;
      assert.deepEqual(result.details.findings, [{ ...finding, category: "correctness", verdict: "CONFIRMED" }]);
      assert.equal(result.details.coverage, undefined);
    } finally {
      checkSweepRanking = false;
    }
  });
  for (const effort of ["high", "max"]) await t.test("typed " + effort + " reads the target without Bash or workers", async () => {
    const { requests, events } = await review(effort, "read,pi_review_changes,report_findings");
    assert.equal(requests.length, 3);
    assert.match(requests[0].user, /"target":"review.txt","format":"diff"/);
    assert.match(requests[0].user, effort === "max" ? /Work through \*\*10 angles\*\* yourself, in sequence/ : /8 independent finder angles/);
    const results = events.filter(e => e.type === "tool_execution_end");
    assert.deepEqual(results.map(e => e.toolName), ["pi_review_changes", "report_findings"]);
    assert.match(results[0].result.content[0].text, /\+enabled=false/);
    assert.deepEqual(results[1].result.details.findings, [finding]);
  });
  await t.test("a native pi-subagents reviewer inherits the requested max model and effort", async t => {
    const installed = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "npm/node_modules/pi-subagents/index.js");
    try { await access(installed); } catch { return t.skip("optional pi-subagents plugin is not installed"); }
    const { requests, events } = await review("max", "bash,read,pi_review_changes,report_findings,subagent", installed);
    assert.match(requests[0].user, /fixture\/deepseekv4\.1-flash:max/);
    const results = events.filter(e => e.type === "tool_execution_end" && e.toolName === "subagent");
    assert.equal(results.length, 4);
    for (const event of results) assert.ok(!event.isError, JSON.stringify(event.result.content).slice(0, 1200));
    for (const assignment of ["native reviewer fixture", "native parallel 1", "native parallel 2", "native script 1", "native script 2",
      "custom profile direct", "custom profile parallel", "custom profile script"]) {
      assert.ok(requests.some(r => !r.tools.includes("pi_review_changes") && r.user.includes("[" + assignment + "]")),
        JSON.stringify(results.at(-1).result.content).slice(0, 1200));
    }
  });
  await t.test("the default max review delegates fresh read-only children through the pi-subagents manager", async t => {
    const installed = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "npm/node_modules/pi-subagents/index.js");
    try { await access(installed); } catch { return t.skip("optional pi-subagents plugin is not installed"); }
    const observer = join(dir, "observe-native-review.js");
    const log = join(dir, "delegations.jsonl");
    const deny = join(dir, "deny-reviewer");
    const ceiling = createRequire(installed).resolve("pi-subagents/capability-ceiling");
    await writeFile(observer, `import { appendFileSync, existsSync } from "node:fs";
import { registerSubagentCapabilityCeiling } from ${JSON.stringify(ceiling)};
export default function observe(pi) {
  for (const event of ["request", "started", "response", "cancel"]) {
    pi.events.on("prompt-template:subagent:" + event, data =>
      appendFileSync(${JSON.stringify(log)}, JSON.stringify({ event, ...data }) + "\\n"));
  }
  pi.on("session_start", (_event, ctx) => {
    if (existsSync(${JSON.stringify(deny)})) registerSubagentCapabilityCeiling({
      sessionId: ctx.sessionManager.getSessionId(), source: "test-deny-reviewer", ceiling: { allowedAgents: [] },
    });
    const timer = setInterval(() => {
      if (existsSync(${JSON.stringify(cancelFile)})) {
        clearInterval(timer);
        ctx.abort();
      }
    }, 10);
    timer.unref();
  });
}`);
    const readTrace = async () => (await readFile(log, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line));
    const tools = "read,bash,edit,write,pi_review_changes,subagent";
    await writeFile(join(agentDir, "agents/reviewer.md"), [
      "---", "name: reviewer", "description: Review fixture", "tools: read,bash,edit,write", "systemPromptMode: replace", "---",
      "This is the wide-tools reviewer fixture. Report your assigned finding.",
    ].join("\n"));
    peak = 0;
    await writeFile(log, "");
    const { requests, events } = await review("max", tools, [installed, observer], "/review max --fix review.txt");
    const trace = await readTrace();
    const launches = trace.filter(entry => entry.event === "request");
    assert.equal(launches.length, 12);
    assert.equal(new Set(launches.map(entry => entry.ownerRunId)).size, 1);
    assert.equal(new Set(launches.map(entry => entry.nodeId)).size, 12);
    assert.equal(new Set(launches.map(entry => entry.requestId)).size, 12);
    for (const launch of launches) {
      assert.equal(launch.agent, "reviewer");
      assert.equal(launch.context, "fresh");
      assert.equal(launch.model, "fixture/" + model);
      assert.equal(launch.thinking, "max");
      const matches = trace.filter(entry => entry.requestId === launch.requestId && entry.ownerRunId === launch.ownerRunId && entry.nodeId === launch.nodeId);
      assert.equal(matches.filter(entry => entry.event === "started").length, 1);
      const responses = matches.filter(entry => entry.event === "response");
      assert.equal(responses.length, 1);
      assert.equal(responses[0].status, "completed", responses[0].error);
      assert.ok(responses[0].runId);
    }
    assert.ok(peak > 1, "finder provider requests overlap");
    assert.ok(requests[0].tools.includes("subagent") && requests[0].tools.includes("write") && requests[0].tools.includes("edit"));
    const children = requests.filter(request => !request.tools.includes("subagent") && request.user.includes("[fixture "));
    assert.equal(children.length, 12);
    const assignments = children.map(child => {
      assert.doesNotMatch(child.user, /10 independent finder angles/);
      assert.match(child.user, /\+enabled=false/);
      assert.match(JSON.stringify(child.body), /wide-tools reviewer fixture/);
      assert.ok(child.tools.includes("read"));
      assert.ok(!child.tools.some(name => ["edit", "write", "bash", "subagent"].includes(name)));
      return child.user.match(/\[fixture ([^\]]+)\]/)[1];
    });
    assert.deepEqual(assignments.slice(0, 10).sort(), Array.from({ length: 10 }, (_, i) => "finder " + (i + 1)).sort());
    assert.deepEqual(assignments.slice(10), ["verifier", "sweep"]);
    const reviewResult = events.find(event => event.type === "tool_execution_end" && event.toolName === "pi_review_changes").result;
    assert.deepEqual(reviewResult.details.findings, [finding]);
    assert.equal(reviewResult.usage.totalTokens, requests.length * 15);

    const configDir = join(agentDir, "extensions/subagent");
    await mkdir(configDir, { recursive: true });
    const config = join(configDir, "config.json");
    await writeFile(config, JSON.stringify({ maxSubagentSpawnsPerSession: 2 }));
    await writeFile(log, "");
    const capped = await review("max", tools, [installed, observer]);
    const cappedTrace = await readTrace();
    const finderIds = new Set(cappedTrace.filter(entry => entry.event === "request" && /\[fixture finder \d+\]/.test(entry.task))
      .map(entry => entry.requestId));
    assert.equal(finderIds.size, 10);
    const terminals = cappedTrace.filter(entry => entry.event === "response");
    assert.equal(terminals.filter(entry => finderIds.has(entry.requestId) && entry.status === "completed").length, 2);
    const refused = terminals.filter(entry => entry.status === "failed");
    assert.equal(refused.filter(entry => finderIds.has(entry.requestId)).length, 8);
    const verifier = cappedTrace.find(entry => entry.event === "request" && entry.task.includes("[fixture verifier]"));
    assert.ok(verifier && refused.some(entry => entry.requestId === verifier.requestId), "completed finders still consume their session slots");
    for (const entry of refused) assert.match(entry.error, /spawn limit reached.*2\/2 used/i);
    const cappedChildren = capped.requests.filter(request => !request.tools.includes("subagent"));
    assert.equal(cappedChildren.length, 2);
    assert.ok(cappedChildren.every(request => /\[fixture finder \d+\]/.test(request.user)));
    assert.match(JSON.stringify(capped.requests.at(-1).body.input), /2\/2 used/);
    await rm(config);

    await writeFile(log, "");
    await writeFile(deny, "");
    const denied = await review("max", tools, [installed, observer]);
    const refusals = (await readTrace()).filter(entry => entry.event === "response");
    assert.equal(refusals.length, 10);
    for (const response of refusals) {
      assert.equal(response.status, "failed");
      assert.match(response.error, /test-deny-reviewer/);
    }
    assert.ok(denied.requests.every(request => request.tools.includes("subagent")), "a refused child never reaches the provider");
    assert.match(JSON.stringify(denied.requests.at(-1).body.input), /test-deny-reviewer/);
    const deniedResult = denied.events.find(event => event.type === "tool_execution_end" && event.toolName === "pi_review_changes").result;
    assert.equal(deniedResult.details.delegationErrors.length, 10);
    assert.match(deniedResult.content[0].text, /10 failed reviewer attempts/);

    await rm(deny);
    await writeFile(log, "");
    cancelFinders = true;
    const aborted = await review("max", tools, [installed, observer]);
    const abortedTrace = await readTrace();
    const abortedIds = abortedTrace.filter(entry => entry.event === "request").map(entry => entry.requestId).sort();
    assert.equal(abortedIds.length, 10);
    assert.deepEqual(abortedTrace.filter(entry => entry.event === "cancel").map(entry => entry.requestId).sort(), abortedIds);
    assert.deepEqual(abortedTrace.filter(entry => entry.event === "response" && entry.status === "cancelled")
      .map(entry => entry.requestId).sort(), abortedIds);
    assert.ok(aborted.requests.every(request => !/\[fixture (verifier|sweep)\]/.test(request.user)));
    assert.equal(active, 0);
  });
});
