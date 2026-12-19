import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import register from "../index.js";

const exec = promisify(execFile);
const extension = fileURLToPath(new URL("../index.js", import.meta.url));
const finding = { file: "review.txt", line: 1, summary: "The check is disabled.", failure_scenario: "A default run skips validation." };
const expected = "1 finding:\n\n1. `review.txt:1`: The check is disabled.\n\n   Failure scenario: A default run skips validation.";

test("/simplify tells the lead how to gather the diff in both review modes", async () => {
  const handlers = new Map();
  let tools = ["bash", "pi_review_changes", "subagent"];
  register({
    on: (event, handler) => handlers.set(event, handler),
    getActiveTools: () => tools,
    registerTool() {},
    registerCommand() {},
    registerShortcut() {},
    registerMessageRenderer() {},
  });
  const simplify = async command => {
    const result = await handlers.get("input")({ text: command }, {});
    assert.equal(result.action, "transform");
    assert.doesNotMatch(result.text, /already present|is in this task as `Patch`/);
    return result.text;
  };

  const fanout = await simplify("/simplify");
  assert.match(fanout, /First call pi_review_changes once/);
  assert.doesNotMatch(fanout, /subagent/);

  tools = ["bash"];
  const quotedTarget = '/simplify "src/file with spaces.js"';
  const inline = await simplify(quotedTarget);
  assert.match(inline, /^Review target: `"src\/file with spaces\.js"`/);
  assert.match(inline, /Run `git diff @\{upstream\}\.\.\.HEAD`/);
  assert.match(inline, /review that target instead/);
  assert.match(inline, /single-pass inline cleanup/);
  assert.match(await simplify("/simplify `src/file with spaces.js`"), /^Review target: `src\/file with spaces\.js`\n/);

  tools = ["pi_review_changes"];
  const builtIn = await simplify(quotedTarget);
  assert.ok(builtIn.includes(JSON.stringify({ operation: "simplify", target: "src/file with spaces.js", limit: "all" })));
  assert.equal(await simplify("/simplify `src/file with spaces.js`"), builtIn);
  assert.ok((await simplify('/simplify "`literal.js`"')).includes('"target":"`literal.js`"'));
  assert.ok((await simplify("/simplify src/a`b.js")).includes('"target":"src/a`b.js"'));
  assert.equal(await simplify("/simplify"), fanout);

  for (const enabled of [[], ["pi_review_changes"]]) {
    tools = enabled;
    for (const text of ["/simplify ``", "/simplify --staged ``", "/simplify staged changes to ``"]) {
      const warnings = [];
      const result = await handlers.get("input")({ text }, { hasUI: true, ui: { notify: msg => warnings.push(msg) } });
      assert.equal(result.action, "handled");
      assert.match(warnings[0], /Empty \/simplify target/);
    }
  }
});

test("Pi exposes review work before returning the report", async t => {
  const cleanups = Array.from({ length: 33 }, (_, i) => ({
    file: "review.txt", line: i + 1, summary: "Reuse helper " + i, failure_scenario: "Duplicated code",
  }));
  const dir = await mkdtemp(join(tmpdir(), "review-command-"));
  const agentDir = join(dir, "agent");
  const requests = [];
  let pauseAfterRead;
  let providerFailure = false;
  let emptyReply = false;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { messages, tools, model } = JSON.parse(Buffer.concat(chunks).toString());
    const available = tools.map(tool => tool.function.name);
    const used = messages.flatMap(m => (m.tool_calls ?? []).map(call => call.function.name));
    const prompt = messages.filter(m => m.role === "user").flatMap(m =>
      Array.isArray(m.content) ? m.content.map(part => part.text) : [m.content]).join("\n");
    if (pauseAfterRead && used.includes("read")) {
      pauseAfterRead.reached.resolve(true);
      await pauseAfterRead.resume.promise;
    }
    requests.push({ model, messages, used, available });
    if (providerFailure) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "Fixture review rejected", type: "invalid_request_error" } }));
    }
    const outer = available.includes("pi_review_changes") && !["native", "typed-fixes"].includes(model);
    const restricted = model === "typed-fixes" && !available.includes("bash") && available.includes("pi_review_changes");
    let name, args, reply;
    if (model === "simplify") {
      const writes = used.filter(tool => tool === "pi_simplify_write").length;
      const edits = used.filter(tool => tool === "pi_simplify_edit").length;
      if (available.includes("pi_review_changes") && !used.includes("pi_review_changes")) {
        name = "pi_review_changes";
        args = { operation: "simplify", target: "", limit: "all" };
      } else if (available.includes("report_findings") && !used.includes("report_findings")) {
        name = "report_findings";
        args = { findings: prompt.includes("### Reuse") ? cleanups : [] };
      } else if (prompt.startsWith("Dedup candidates")) {
        reply = JSON.stringify(cleanups.map((_, i) => [i]));
      } else if (available.includes("pi_simplify_edit") && edits < 2) {
        name = "pi_simplify_edit";
        args = { path: "partially-staged.txt", edits: [{ oldText: edits ? "simplified once" : "unstaged", newText: edits ? "simplified twice" : "simplified once" }] };
      } else if (available.includes("pi_simplify_write") && writes < 3) {
        name = "pi_simplify_write";
        args = { path: writes ? "edited-later.txt" : "created-by-simplify.txt", content: `simplified ${writes}\n` };
      }
    } else if ((outer || restricted) && !used.includes("pi_review_changes") && !messages.some(m => m.content === "Continue normally.")) {
      name = "pi_review_changes";
      args = { operation: "review", target: "", effort: model === "max" ? "max" : "high" };
      if (restricted) args = { operation: "review", target: "", format: "diff" };
      else if (model !== "direct") args.format = "text";
    } else if (!outer) {
      const read = available.includes("bash") ? "bash" : "read";
      if (model === "max" && available.includes("subagent") && !used.includes("subagent")) {
        name = "subagent";
        args = { description: "Check defaults", task: "Read review.txt and check the default." };
      } else if (prompt.includes("/pull/47") && !available.includes("subagent") && !used.includes("read_review_diff")) {
        name = "read_review_diff";
        args = { page: 4 };
      } else if (available.includes("write") && !used.includes("write") && messages.some(m => JSON.stringify(m.content).includes("Apply the actionable findings"))) {
        name = "write";
        args = { path: "review.txt", content: "checked=true\n" };
      } else if (available.includes("bash") && !used.includes("bash") && /glab mr note (42|43)\b/.test(prompt)) {
        name = "bash";
        args = { command: prompt.includes('glab mr note 43 with -R "https://gitlab.com/other/team/project"')
          ? "glab mr note 43 -R https://gitlab.com/other/team/project -m 'fixture finding'" : "glab mr note 42 -m 'fixture finding'" };
      } else if (available.includes("read_review_pr_file") && prompt.includes("/pull/44/")) {
        if (!used.includes("read_review_pr_file")) {
          name = "read_review_pr_file";
          args = { path: "lib/remote rule.js" };
        }
      } else if (available.includes("check_review_syntax") && prompt.includes("Target: parse.js")) {
        if (!used.includes("check_review_syntax")) {
          name = "check_review_syntax";
          args = { path: "parse.js" };
        }
      } else if (!used.includes(read) && !used.includes("subagent")) {
        name = read;
        args = read === "bash" ? { command: "git diff HEAD -- review.txt" } : { path: "review.txt" };
      } else if ((model === "fork" || (model === "max" && !available.includes("subagent"))) &&
        available.includes("read_review_git") && used.filter(tool => tool === "read_review_git").length < 3) {
        name = used.includes("grep") ? "read_review_git" : "grep";
        args = name === "grep" ? { pattern: "sentinel|missing", path: "history.txt" }
          : [{ action: "log", path: "history.txt" }, { action: "show", path: "history.txt", revision: "HEAD" },
            { action: "blame", path: "history.txt" }][used.filter(tool => tool === name).length];
      } else if (available.includes("report_findings") && (!used.includes("report_findings") ||
        (model === "typed-fixes" && used.filter(tool => tool === "report_findings").length === 1 &&
          messages.some(m => JSON.stringify(m.content).includes("After applying fixes, call report_findings again"))))) {
        name = "report_findings";
        args = { level: "high", findings: used.includes("report_findings") ? [{ ...finding, outcome: "skipped" }] : [finding] };
      }
    }
    if (emptyReply) name = undefined;
    const delta = name
      ? { tool_calls: [{ index: 0, id: "call" + requests.length, type: "function", function: { name, arguments: JSON.stringify(args) } }] }
      : { content: emptyReply ? "" : ["fork", "max"].includes(model) && !outer ? JSON.stringify([finding]) : reply ?? "Review complete." };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const [part, finish] of [[{ role: "assistant" }, null], [delta, null], [{}, name ? "tool_calls" : "stop"]]) {
      res.write("data: " + JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model,
        ...(finish ? { usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } } : {}),
        choices: [{ index: 0, delta: part, finish_reason: finish }] }) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  await mkdir(agentDir);
  const bin = join(dir, "bin");
  await mkdir(bin);
  const logCommand = '#!/bin/sh\nprintf "%s\\n" "$0 $*" >> "$REVIEW_CLI_LOG"\n';
  await writeFile(join(bin, "glab"), logCommand + 'printf "%s\\n" "remote review fixture"\n', { mode: 0o755 });
  const head = "abcd".repeat(10);
  const remoteHead = JSON.stringify({ url: "https://github.com/org/repo/pull/44", headRefOid: head,
    headRepositoryOwner: { login: "author" }, headRepository: { name: "fork" } });
  await writeFile(join(bin, "gh"), logCommand + `case "$1 $2" in
  "pr view") case "$*" in
    *branch-review) printf '%s\\n' '{"url":"https://github.com/org/repo/pull/46","headRefName":"branch-review","state":"OPEN"}' ;;
    *) printf '%s\\n' '${remoteHead}' ;;
  esac ;;
  "api --method") printf '%s\\n' 'PR_HEAD_FILE_CONTENTS' ;;
  "api repos/org/repo/pulls/45/files") printf '%s\\n' '[[{"filename":"first.txt","patch":"+page_one"}],[{"filename":"second.txt","patch":"+page_two"},{"filename":"image.png"}]]' ;;
  "pr diff") case "$3" in */pull/45) exit 1 ;; */pull/47) cat "$REVIEW_REMOTE_PATCH"; exit ;; esac; printf '%s\\n' 'remote review fixture' ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const cliLog = join(dir, "remote.log");
  const modes = ["native", "fork", "direct", "max", "typed-fixes"];
  const subagentExtension = join(dir, "test-subagent.js");
  await writeFile(subagentExtension, 'export default pi => pi.registerTool({ name: "subagent", label: "Subagent", description: "Available to this session", parameters: {type:"object",properties:{}}, async execute() { throw Error("Unexpected outer delegation"); } });');
  const provider = { baseUrl: "http://127.0.0.1:" + server.address().port + "/v1", api: "openai-completions", apiKey: "fixture",
    // The fixture modes stand in for models that can think at every review
    // effort; bare-no-map deliberately cannot, for the clamp notice.
    models: [...modes, "bare-no-map", "simplify"].map(id => ({ id, reasoning: true, contextWindow: 128000, maxTokens: 2048,
      thinkingLevelMap: id === "bare-no-map" ? undefined
        : { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" } })) };
  await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: { fixture: provider } }));
  const git = (...args) => exec("git", args, { cwd: dir });
  await git("init", "-b", "main");
  await writeFile(join(dir, "review.txt"), "checked=true\n");
  await writeFile(join(dir, "history.txt"), "sentinel before\n");
  await git("add", "review.txt", "history.txt");
  await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "fixture");
  await writeFile(join(dir, "review.txt"), "checked=false\n");
  const baseArgs = ["--no-session", "--offline", "--no-extensions",
      "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-mcp", "-e", extension,
      "--provider", "fixture", "--thinking", "low"];
  const env = { ...process.env, PATH: bin + ":" + process.env.PATH, REVIEW_CLI_LOG: cliLog, REVIEW_REMOTE_PATCH: join(dir, "remote.diff"),
    PI_REVIEW_REPORT_FINDINGS: "", PI_CODING_AGENT_DIR: agentDir };
  const cli = async (mode, output, selected, ...prompts) => {
    const args = selected.some(arg => arg === "--session-dir" || arg === "--session")
      ? baseArgs.filter(arg => arg !== "--no-session") : baseArgs;
    const run = exec("pi", ["-p", "--mode", output, ...args, "--model", mode, ...selected, ...prompts],
      { cwd: dir, env, timeout: 30000, maxBuffer: 2 ** 22 });
    run.child.stdin.end();
    return (await run).stdout;
  };
  await t.test("background review releases the launch signal after failed attachment reads", async () => {
    let review, launchSignal;
    register({
      on() {}, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {},
      getSettings: () => ({}),
      registerTool(tool) { if (tool.name === "pi_review_changes") review = tool; },
    });
    const ctx = {
      cwd: dir, mode: "tui", model: {}, ui: { setWidget() {} },
      reviewActions: { attachmentReads: [{ mention: "missing/", name: "ls", args: { path: "missing" } }] },
      async executeTool(_name, _args, { signal }) {
        launchSignal = signal;
        return { isError: true, result: { content: [{ type: "text", text: "Missing directory" }] } };
      },
    };
    const launch = () => review.execute("review", { operation: "review", format: "text", target: "review.txt" },
      new AbortController().signal, undefined, ctx);
    assert.match((await launch()).content[0].text, /Running in the background/);
    assert.equal(launchSignal.aborted, true);

    ctx.executeTool = async (_name, _args, { signal }) => {
      launchSignal = signal;
      throw Error("Read failed");
    };
    await assert.rejects(launch(), /Read failed/);
    assert.equal(launchSignal.aborted, true);
  });
  for (const mode of modes) await t.test(mode, async () => {
    const selected = { native: ["--tools", "bash,read,report_findings,pi_review_changes"], fork: [],
      direct: ["--tools", "read,pi_review_changes"], max: ["-e", subagentExtension, "--tools", "bash,read,pi_review_changes,subagent"],
      "typed-fixes": ["--tools", "read,bash,report_findings,pi_review_changes"] }[mode];
    const prompt = { native: "/code-review high", fork: "/review med", max: "/review max", direct: "Call pi_review_changes at high effort.",
      "typed-fixes": "/review high --fix" }[mode];
    const stdout = await cli(mode, "json", selected, prompt);
    const events = stdout.trim().split("\n").filter(s => s.startsWith("{")).map(s => JSON.parse(s));
    const starts = events.filter(e => e.type === "tool_execution_start").map(e => e.toolName);
    const expectedStarts = { native: ["bash", "report_findings"], "typed-fixes": ["bash", "report_findings", "report_findings"],
      fork: ["pi_review_changes", "read", "bash", "bash", "bash", "bash"] };
    assert.deepEqual(starts, expectedStarts[mode === "max" ? "fork" : mode] ?? ["pi_review_changes", "read"]);
    const report = events.find(e => e.type === "tool_execution_end" && e.result.details?.findings);
    assert.equal(report.result.details.findings[0].summary, finding.summary);
    const recipe = mode === "max" ? "10 independent finder angles" : "8 independent finder angles";
    assert.ok(requests.some(req => req.model === mode && JSON.stringify(req.messages).includes(recipe)));
    if (mode === "max") assert.ok(requests.some(req => req.model === mode && req.used.includes("subagent")));
    if (mode === "direct") assert.ok(requests.some(req => req.model === mode && req.used.includes("report_findings")));
    if (mode === "fork" || mode === "max") {
      const resultMessage = events.find(e => e.type === "message_end" && e.message.toolName === "pi_review_changes").message;
      assert.equal(resultMessage.usage.totalTokens, 15 * requests.filter(req => req.model === mode).length);
      assert.ok(requests.filter(req => req.model === mode).every(req => !req.available.includes("pi_review_changes")));
      const last = events.findLast(e => e.type === "message_end" && e.message.role === "assistant");
      assert.equal(last.message.content[0].text, expected);
    }
    if (mode === "fork") {
      assert.equal(report.result.details.effort, "medium");
      await assert.rejects(readFile(join(agentDir, "extensions", "ssh352-pi-review", "config.json"), "utf8"), { code: "ENOENT" });
      const repoReads = events.filter(e => e.type === "tool_execution_end" && e.toolName === "bash");
      assert.deepEqual(repoReads.map(e => e.isError), [false, false, false, false]);
      for (const [i, needle] of ["history.txt:1:sentinel", "fixture", "sentinel before", "sentinel before"].entries()) {
        assert.match(repoReads[i].result.content[0].text, new RegExp(needle));
      }
    }
    if (["fork", "max", "direct"].includes(mode)) {
      const update = events.find(e => e.type === "tool_execution_update" && e.partialResult.details?.activity === "read review.txt");
      assert.ok(update && events.indexOf(update) < events.indexOf(report));
    }
  });
  await t.test("explicit max keeps the report free of thinking fallback notices", async () => {
    const stdout = await cli("bare-no-map", "text", [], "/review max");
    assert.doesNotMatch(stdout, /does not support max thinking/);
    assert.match(stdout, /Review complete\./);
  });
  await t.test("plain print returns the complete report and restores the selected provider for the next prompt", async () => {
    assert.equal((await cli("fork", "text", [], "/review high")).trim(), JSON.stringify([finding]));
    assert.equal((await cli("fork", "text", [], "/review high", "Continue normally.")).trim(), "Review complete.");
  });
  await t.test("explicit fixes with a restricted tool set request and issue the second typed report", async () => {
    const before = requests.length;
    const stdout = await cli("typed-fixes", "json", ["--tools", "read,report_findings,pi_review_changes"], "/review high --fix");
    const events = stdout.trim().split("\n").filter(s => s.startsWith("{")).map(s => JSON.parse(s));
    const reports = events.filter(e => e.type === "tool_execution_end" && e.toolName === "report_findings");
    assert.equal(reports.length, 2);
    assert.equal(reports[1].result.details.findings[0].outcome, "skipped");
    assert.ok(requests.slice(before).every(req => req.available.includes("pi_review_changes")));
    const diffRead = events.find(e => e.type === "tool_execution_end" && e.toolName === "pi_review_changes");
    assert.match(diffRead.result.content[0].text, /\+checked=false/);
  });
  await t.test("an anchored GitHub review URL reaches gh intact", async () => {
    const url = "https://github.com/org/repo/pull/42#discussion_r123";
    await cli("fork", "json", [], "/review high " + url);
    assert.ok((await readFile(cliLog, "utf8")).includes("gh pr diff " + url + " --color never"));
  });
  await t.test("GitHub files fallback includes every page and identifies missing patches", async () => {
    const before = requests.length;
    await cli("fork", "text", [], "/review high https://github.example/org/repo/pull/45");
    const input = JSON.stringify(requests[before].messages);
    for (const evidence of ["first.txt", "+page_one", "+page_two", "image.png", "Patch unavailable"]) {
      assert.ok(input.includes(evidence), evidence);
    }
    assert.match(await readFile(cliLog, "utf8"), /api repos\/org\/repo\/pulls\/45\/files --paginate --slurp --hostname github\.example/);
  });
  await t.test("a built-in reviewer reads the last page of the captured remote patch", async () => {
    const before = requests.length;
    await writeFile(env.REVIEW_REMOTE_PATCH, "+remote change\n".repeat(4000) + "+REMOVED_REMOTE_ONLY_FLAG\n");
    await cli("max", "json", ["--tools", "read,pi_review_changes"], "/review max https://github.com/org/repo/pull/47");
    const child = requests.slice(before).find(req => !req.available.includes("subagent") && req.used.includes("read_review_diff"));
    assert.ok(child?.messages.some(message => message.role === "tool" && JSON.stringify(message.content).includes("+REMOVED_REMOTE_ONLY_FLAG")));
  });
  await t.test("restricted slash review sees only the review turn and the parent still retains its history", async () => {
    await writeFile(join(dir, "review-notes.txt"), "Review-only marker 1149\n");
    const before = requests.length;
    await cli("native", "text", ["--tools", "read,bash",
      "--system-prompt", "Parent-only replacement 9552", "--append-system-prompt", "Parent-only system 8441"],
      "Parent-only marker 7741", "/review max review.txt @review-notes.txt", "Continue normally.");
    const turns = requests.slice(before);
    const review = turns.filter(call => JSON.stringify(call.messages).includes("10 angles") &&
      !JSON.stringify(call.messages).includes("Continue normally."));
    assert.ok(review.length);
    assert.ok(review.every(call => {
      const body = JSON.stringify(call.messages);
      return body.includes("Review-only marker 1149") && !/Parent-only (?:marker|system|replacement)/.test(body);
    }));
    const followup = JSON.stringify(turns.at(-1).messages);
    assert.match(followup, /Parent-only marker 7741/);
    assert.match(followup, /Parent-only system 8441/);
    assert.match(followup, /Parent-only replacement 9552/);
    assert.doesNotMatch(followup, /Review-only marker|10 angles/);
  });
  await t.test("comment resolves an open branch PR and gathers the PR patch", async () => {
    await git("branch", "branch-review");
    const before = requests.length;
    await cli("fork", "text", [], "/review high --comment branch-review");
    const messages = JSON.stringify(requests[before].messages);
    assert.match(messages, /Target: https:\/\/github\.com\/org\/repo\/pull\/46/);
    assert.match(messages, /Post each anchored finding/);
    const calls = await readFile(cliLog, "utf8");
    assert.match(calls, /pr view --json url,headRefName,state -- branch-review/);
    assert.match(calls, /pr diff https:\/\/github\.com\/org\/repo\/pull\/46 --color never/);
  });
  await t.test("GitHub Files changed and Changes links retain their PR comment routing", async () => {
    for (const tab of ["files", "changes"]) {
      const url = "https://github.com/org/repo/pull/42/" + tab + "#diff-0123";
      const before = requests.length;
      await cli("fork", "json", [], "/review high --comment " + url);
      assert.ok((await readFile(cliLog, "utf8")).includes("gh pr diff " + url + " --color never"));
      const reviewer = requests[before];
      assert.ok(reviewer.available.includes("bash"));
      assert.match(JSON.stringify(reviewer.messages), /Post each anchored finding/);
    }
  });
  await t.test("a read-only GitHub fork can read a file from the contributor's exact head", async () => {
    const url = "https://github.com/org/repo/pull/44/files";
    const before = requests.length;
    await cli("fork", "json", [], "/review max " + url);
    assert.ok(!requests[before].available.includes("bash"));
    assert.ok(requests[before].available.includes("read_review_pr_file"));
    assert.match(JSON.stringify(requests[before + 1].messages), /PR_HEAD_FILE_CONTENTS/);
    const calls = await readFile(cliLog, "utf8");
    assert.ok(calls.includes("gh pr view " + url + " --json url,headRefOid,headRepository,headRepositoryOwner"));
    assert.ok(calls.includes("gh api --method GET --hostname github.com -H Accept: application/vnd.github.raw+json " +
      "repos/author/fork/contents/lib/remote%20rule.js?ref=" + head));
  });
  await t.test("a read-only fork can check local JavaScript syntax", async () => {
    await writeFile(join(dir, "parse.js"), "const value = ;\n");
    // A staged addition is part of the review scope.
    await git("add", "parse.js");
    try {
      const before = requests.length;
      await cli("fork", "json", [], "/review high parse.js");
      assert.ok(!requests[before].available.includes("bash"));
      assert.match(JSON.stringify(requests[before + 1].messages), /SyntaxError/);
    } finally {
      await git("reset", "--", "parse.js");
      await rm(join(dir, "parse.js"));
    }
  });
  await t.test("numeric MR selects glab and posts the requested comment inside the fork", async () => {
    await git("remote", "add", "origin", "git@gitlab.com:example/project.git");
    const before = requests.length;
    await cli("fork", "json", [], "/review high 42 --comment");
    assert.match(await readFile(cliLog, "utf8"), /glab mr diff 42 --color=never/);
    const outer = requests.slice(before).filter(req => req.available.includes("pi_review_changes"));
    assert.equal(outer.length, 0);
    assert.match(await readFile(cliLog, "utf8"), /glab mr note 42 -m fixture finding/);
    await cli("fork", "json", [], "/review high --comment https://gitlab.com/other/team/project/-/merge_requests/43/diffs#note_5");
    assert.match(await readFile(cliLog, "utf8"), /glab mr diff 43 -R https:\/\/gitlab\.com\/other\/team\/project --color=never/);
    assert.match(await readFile(cliLog, "utf8"), /glab mr note 43 -R https:\/\/gitlab\.com\/other\/team\/project -m fixture finding/);
  });
  await t.test("a requested fix uses the fork's edit tools and keeps its finder read-only", async () => {
    const before = requests.length;
    try {
      await cli("max", "json", ["-e", subagentExtension], "/review max --fix");
      assert.equal(await readFile(join(dir, "review.txt"), "utf8"), "checked=true\n");
      const runs = requests.slice(before);
      assert.ok(runs.some(req => req.available.includes("subagent") && req.used.includes("write")));
      const children = runs.filter(req => !req.available.includes("subagent"));
      assert.ok(children.some(req => req.used.includes("read")));
      assert.ok(children.every(req => !req.available.some(name => ["bash", "edit", "write"].includes(name))));
      assert.ok(runs.every(req => !req.available.includes("pi_review_changes")));
    } finally {
      await writeFile(join(dir, "review.txt"), "checked=false\n");
    }
  });
  await t.test("scripted reviews use explicit overrides without changing interactive defaults", async () => {
    const before = requests.length;
    const preferences = join(agentDir, "ssh352-pi-review");
    await mkdir(preferences);
    await writeFile(join(preferences, "effort"), '"high"');
    await writeFile(join(preferences, "limit"), "5");
    const tools = ["--tools", "read,bash,report_findings,pi_review_changes"];
    try {
      await cli("fork", "text", tools, "/review max --max-findings 1");
      assert.match(JSON.stringify(requests[before].messages), /at most 1 object/);
      await cli("fork", "json", [], "/review med --max-findings default");
      const answer = await cli("fork", "text", tools, "/review");
      assert.match(answer, /^Reusing high review effort\./);
      assert.match(answer, /Reusing --max-findings 5/);
      // The recipe must honour the reused value, not fall back to the cell cap
      // while the notice promises 5.
      assert.ok(!/supports up to/.test(answer));
      // Without the nested-review tool the same run builds the recipe inline,
      // and that recipe must carry the reused 5 rather than the cell cap.
      const inlineAt = requests.length;
      await cli("fork", "json", ["--tools", "read,report_findings"], "/review");
      const inline = JSON.stringify(requests[inlineAt].messages);
      assert.match(inline, /≤5 findings/);
      assert.match(inline, /at most 5 entries/);
      assert.ok(answer.trimEnd().endsWith(JSON.stringify([finding])));
      assert.equal(await readFile(join(preferences, "effort"), "utf8"), '"high"');
      assert.equal(await readFile(join(preferences, "limit"), "utf8"), "5");
      assert.ok(requests.slice(before, inlineAt).every(req => !req.available.includes("pi_review_changes") && !req.available.includes("report_findings")));
    } finally {
      await rm(preferences, { recursive: true, force: true });
    }
  });
  await t.test("a persisted fork saves the read result in a separate Pi session", async () => {
    const sessions = join(dir, "saved-sessions");
    const answer = await cli("fork", "text", ["--session-dir", sessions], "/review high");
    assert.equal(answer.trim(), JSON.stringify([finding]));
    const names = await readdir(sessions);
    const parent = names.find(name => name.endsWith(".jsonl"));
    assert.ok(parent);
    const reviews = join(sessions, parent.slice(0, -".jsonl".length), "reviews");
    const children = await readdir(reviews);
    assert.equal(children.length, 1);
    const saved = (await readFile(join(reviews, children[0]), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    assert.ok(saved.some(entry => entry.message?.role === "toolResult" && entry.message.toolName === "read" &&
      entry.message.content.some(block => block.text?.includes("checked=false"))));
    assert.ok(saved.some(entry => entry.message?.role === "assistant" &&
      entry.message.content.some(block => block.text === JSON.stringify([finding]))));
  });
  await t.test("plain-print review diagnostics are returned on stdout", async () => {
    try {
      providerFailure = true;
      for (const effort of ["high", "max"]) {
        const before = requests.length;
        const answer = await cli("fork", "text", [], "/review " + effort);
        assert.match(answer, /^API Error: .*Fixture review rejected/m);
        assert.equal(requests.length - before, 1);
      }
      providerFailure = false;
      emptyReply = true;
      assert.equal((await cli("fork", "text", [], "/review high")).trim(), "Command completed");
    } finally {
      providerFailure = false;
      emptyReply = false;
    }
  });
  await t.test("the Pi environment flag enables structured findings", async () => {
    const before = requests.length;
    env.PI_REVIEW_REPORT_FINDINGS = "yes";
    try {
      const stdout = await cli("native", "json", [], "/review high");
      const events = stdout.trim().split("\n").filter(s => s.startsWith("{")).map(s => JSON.parse(s));
      const reports = events.filter(e => e.type === "tool_execution_end" && e.toolName === "report_findings");
      assert.deepEqual(reports[0]?.result.details.findings, [finding]);
      assert.ok(requests[before].available.includes("report_findings"));
    } finally {
      env.PI_REVIEW_REPORT_FINDINGS = "";
    }
  });
  await t.test("an empty captured diff prints the selected recipe's clean result without provider calls", async () => {
    const before = requests.length;
    assert.equal((await cli("fork", "text", [], "/review low history.txt")).trim(), "(none)");
    assert.equal((await cli("fork", "text", [], "/review high history.txt")).trim(), "[]");
    assert.equal(requests.length, before);
  });
  await t.test("delegated Git reads respect the session Bash hook without exposing Bash", async () => {
    const guard = join(dir, "block-check.js");
    await writeFile(guard, `export default pi => pi.on("tool_call", event =>
      event.toolName === "bash" ? { block: true, reason: "Verification blocked by fixture" } : undefined);`);
    const before = requests.length;
    await cli("max", "json", ["-e", guard], "/review max");
    const child = requests.slice(before).find(r => r.used.includes("read_review_git"));
    assert.ok(child && !child.available.includes("bash"));
    assert.match(JSON.stringify(child.messages.at(-1)), /Verification blocked by fixture/);
  });
  await t.test("a blocked review respects the host hook and issues zero provider requests", async () => {
    const guard = join(dir, "guard.js");
    await writeFile(guard, 'export default pi => pi.on("tool_call", event => event.toolName === "pi_review_changes" ? {block:true,reason:"Review blocked by fixture"} : undefined);');
    const before = requests.length;
    await assert.rejects(cli("fork", "text", ["-e", guard], "/review high"), /Review blocked by fixture/);
    assert.equal(requests.length, before);
  });
  await t.test("Pi shows live reviewers, accepts chat during max and delivers the report", async t => {
    try { await exec("tmux", ["-V"]); } catch { return t.skip("tmux unavailable"); }
    const socket = join(dir, "tmux.sock");
    const tmux = (...args) => exec("tmux", ["-S", socket, ...args], { cwd: dir, env });
    // Wait for the fixture's post-read request before timing terminal redraws.
    // Cold Pi launches can take longer than the screen polling budget under load.
    function holdAfterRead() {
      pauseAfterRead = { reached: Promise.withResolvers(), resume: Promise.withResolvers() };
    }
    async function waitForRead() {
      const reached = await Promise.race([pauseAfterRead.reached.promise, delay(30_000, false, { ref: false })]);
      if (!reached) assert.fail("Timed out waiting for the reviewer to read review.txt\n" +
        (await tmux("capture-pane", "-p")).stdout);
    }
    holdAfterRead();
    t.after(async () => {
      pauseAfterRead.resume.resolve();
      pauseAfterRead = undefined;
      await tmux("kill-server").catch(() => {});
    });
    await tmux("new-session", "-d", "-x", "125", "-y", "45", "pi", ...baseArgs, "--model", "fork", "/review high --max-findings 5");
    async function screen(pattern) {
      let frame;
      for (let i = 0; i < 100; i++) {
        frame = (await tmux("capture-pane", "-p")).stdout;
        if (pattern.test(frame)) return frame;
        await delay(100);
      }
      assert.match(frame, pattern);
    }
    await waitForRead();
    const notification = await screen(/1 agent .*1 tool/);
    assert.match(notification, /Running in the background as @code-review *$/m);
    await tmux("send-keys", "M-a");
    const progress = await screen(/Reviewing changes · Read review\.txt · 1 tool use · \d+s · \d+ tokens/);
    assert.doesNotMatch(progress, /Model turn|characters received/);
    await tmux("send-keys", "Enter");
    await screen(/esc back/);
    pauseAfterRead.resume.resolve();
    await screen(/^(?![\s\S]*Local agents ·)[\s\S]*The check is disabled\./);
    const preferences = join(agentDir, "extensions", "ssh352-pi-review", "config.json");
    assert.deepEqual(JSON.parse(await readFile(preferences, "utf8")), { effort: "high", limit: 5 });

    // The fixture lead requests one reviewer. Hold that child after a read
    // to inspect both contexts without loading an external subagent tool.
    const startingAt = requests.length;
    holdAfterRead();
    const guard = join(dir, "block-read.js");
    await writeFile(guard, 'export default pi => pi.on("tool_call", e => e.toolName === "read" ? {block:true,reason:"Blocked background read"} : undefined);');
    await writeFile(preferences, JSON.stringify({ effort: "max", limit: 5 }));
    await tmux("new-window", "-n", "max", "pi", ...baseArgs, "-e", guard, "--model", "max", "/code-review");
    await waitForRead();
    const launch = await screen(/2 agents .*2 tools/);
    assert.match(launch, /Reusing max review effort\.[\s\S]*Reusing --max-findings 5\.[\s\S]*Running in the background/);
    const runs = requests.slice(startingAt);
    assert.equal(runs.length, 2);
    const [lead, child] = runs;
    assert.ok(lead.available.includes("subagent"));
    assert.match(JSON.stringify(lead.messages), /10 independent finder angles/);
    assert.ok(!child.available.includes("subagent"));
    assert.match(JSON.stringify(child.messages), /Read review.txt and check the default/);
    await tmux("send-keys", "Left");
    const agents = await screen(/Local agents · 2 active agents/);
    assert.match(agents, /Reviewing changes/);
    assert.match(agents, /Check defaults/);
    assert.match(agents, /enter view.*f foreground.*x stop.*ctrl\+x ctrl\+k stop all agents/);
    assert.doesNotMatch(agents, /◯ code-review|alt\+a to inspect|enter details|x stop review/);
    await tmux("resize-window", "-x", "84", "-y", "11");
    await tmux("send-keys", "f", "Lead draft");
    await screen(/❯ Lead draft/);
    await tmux("send-keys", "C-b", "Down", "f");
    await screen(/Viewing agent · Check defaults/);
    const childView = await screen(/enter send/);
    assert.doesNotMatch(childView, /Lead draft/);
    await tmux("send-keys", "fix ths", "Left", "i", "Enter");
    await screen(/1 queued/);
    await tmux("send-keys", "C-b", "Up", "f");
    await screen(/❯ Lead draft/);
    await tmux("send-keys", "Enter");
    await screen(/1 queued/);
    await tmux("send-keys", "C-b", "Down");
    await screen(/esc close/);
    await tmux("send-keys", "Enter");
    const detail = await screen(/esc back/);
    assert.match(detail, /Check defaults/);
    assert.match(detail, /read review.txt failed/);
    await tmux("send-keys", "Escape");
    await screen(/esc close/);
    await tmux("send-keys", "Escape");
    await screen(/^(?![\s\S]*esc close)[\s\S]*2 agents .*2 tools/);
    await tmux("resize-window", "-x", "125", "-y", "45");
    await tmux("send-keys", "Continue normally.", "Enter");
    const chat = await screen(/Review complete\./);
    assert.match(chat, /2 agents/);
    pauseAfterRead.resume.resolve();
    const report = await screen(/The check is disabled\./);
    assert.doesNotMatch(report, /Incomplete review/);
    assert.match(report, /Code review · max · \d+ tools · \d+s · [\d.k]+ tokens/);
    const body = report.split("Code review · max · ").at(-1);
    assert.match(body, /Reusing max review effort\.[\s\S]*Reusing --max-findings 5\.[\s\S]*The check is disabled\./);
    assert.doesNotMatch(body, /Running in the background/);
    assert.ok(requests.slice(startingAt).some(r => JSON.stringify(r.messages).includes("Blocked background read")));
    const leadMessages = requests.slice(startingAt).filter(r =>
      r.messages.some(m => m.role === "user" && JSON.stringify(m.content).includes("Lead draft")));
    assert.ok(leadMessages.length > 0 && leadMessages.every(r => r.available.includes("subagent")));
    const steered = requests.slice(startingAt).filter(r =>
      r.messages.some(m => m.role === "user" && JSON.stringify(m.content).includes("fix this")));
    assert.ok(steered.length > 0, "the selected child received the edited message");
    assert.ok(steered.every(r => !r.available.includes("subagent") && !r.available.includes("pi_review_changes") &&
      JSON.stringify(r.messages).includes("Read review.txt and check the default")));
    await tmux("send-keys", "M-a");
    const finished = await screen(/No active review agents\./);
    assert.doesNotMatch(finished, /Local agents ·/);
    holdAfterRead();
    await tmux("send-keys", "/review high", "Enter");
    await waitForRead();
    await screen(/1 agent .*1 tool/);
    await tmux("send-keys", "Left");
    await screen(/1 active agent/);
    await tmux("send-keys", "x");
    await screen(/^(?![\s\S]*Local agents ·)[\s\S]*Review stopped\./);
    pauseAfterRead.resume.resolve();

    holdAfterRead();
    await tmux("send-keys", "/review max", "Enter");
    await waitForRead();
    await screen(/2 agents .*2 tools/);
    await tmux("send-keys", "M-a");
    await screen(/x stop/);
    await tmux("send-keys", "Down", "x");
    // Stopping the child must leave the lead alive to deliver its report.
    const stopped = await screen(/Check defaults stopped by user/);
    assert.doesNotMatch(stopped.split("Code review · max · ").at(-1), /failed reviewer attempt/);
    pauseAfterRead.resume.resolve();

    holdAfterRead();
    await tmux("new-window", "-n", "stop-all", "pi", ...baseArgs, "-e", guard, "--model", "max", "/review max");
    await waitForRead();
    await screen(/2 agents .*2 tools/);
    await tmux("send-keys", "/review-agents", "Enter");
    await screen(/x stop/);
    await tmux("send-keys", "C-x", "C-k");
    await screen(/again to stop agents/);
    await tmux("send-keys", "C-x", "C-k");
    await screen(/^(?![\s\S]*Local agents ·)[\s\S]*Review stopped\./);
    pauseAfterRead.resume.resolve();
  });
  await t.test("simplify undo resumes the checkpoint and preserves later and staged changes", async () => {
    const sessions = join(dir, "simplify-sessions");
    const staged = join(dir, "partially-staged.txt");
    const later = join(dir, "edited-later.txt");
    const created = join(dir, "created-by-simplify.txt");
    await writeFile(staged, "staged\r\n");
    await git("add", "partially-staged.txt");
    const indexBefore = (await git("ls-files", "--stage")).stdout;
    const original = Buffer.from("\uFEFFunstaged\r\n");
    await writeFile(staged, original);
    await writeFile(later, "original\n");
    const startingAt = requests.length;
    const stdout = await cli("simplify", "json", ["--session-dir", sessions], "/simplify");
    const events = stdout.trim().split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line));
    const writes = events.filter(event => event.type === "tool_execution_end");
    const reviewers = requests.slice(startingAt).filter(r => r.available.includes("report_findings") && !r.used.length);
    assert.equal(reviewers.length, 4);
    assert.equal(writes[0].result.details.findings.length, cleanups.length);
    assert.equal(writes[0].result.details.coverage, undefined);
    assert.ok(reviewers.every(r => !r.available.some(name => name.startsWith("pi_simplify_") || name === "subagent" || name === "bash")));
    assert.deepEqual(writes.map(event => [event.toolName, event.isError]), [
      ["pi_review_changes", false],
      ["pi_simplify_edit", false], ["pi_simplify_edit", false], ["pi_simplify_write", false],
      ["pi_simplify_write", false], ["pi_simplify_write", false],
    ]);
    assert.ok(requests.slice(startingAt).every(({ available }) => !available.includes("edit") && !available.includes("write")));
    assert.equal(await readFile(staged, "utf8"), "\uFEFFsimplified twice\r\n");
    assert.equal(await readFile(created, "utf8"), "simplified 0\n");
    const [session] = (await readdir(sessions)).filter(name => name.endsWith(".jsonl"));
    const sessionPath = join(sessions, session);
    const restrictedSession = join(sessions, "restricted-resume.jsonl");
    await writeFile(restrictedSession, await readFile(sessionPath));
    const first = requests.length;
    await cli("simplify", "json", ["--session", sessionPath], "Continue normally.");
    const normal = requests[first];
    assert.match(JSON.stringify(normal?.messages.filter(message => message.role === "user").at(-1)), /Continue normally\./);
    assert.ok(normal?.available.includes("edit"));
    assert.ok(normal?.available.includes("write"));
    assert.ok(!normal?.available.some(tool => tool.startsWith("pi_simplify_")));

    const restricted = requests.length;
    await cli("simplify", "json", ["--session", restrictedSession, "--tools", "-edit"], "Continue with writing only.");
    assert.ok(requests[restricted]?.available.includes("write"));
    assert.ok(!requests[restricted]?.available.includes("edit"));
    assert.ok(!requests[restricted]?.available.some(tool => tool.startsWith("pi_simplify_")));
    await writeFile(later, "simplified 1\n");

    const rpc = exec("pi", ["--mode", "rpc", ...baseArgs.filter(arg => arg !== "--no-session"),
      "--model", "simplify", "--session", sessionPath], { cwd: dir, env, timeout: 30000 });
    rpc.child.stdin.write(JSON.stringify({ id: "undo", type: "prompt", message: "/rewind" }) + "\n");
    let preview;
    let summary;
    for await (const line of createInterface({ input: rpc.child.stdout })) {
      const event = JSON.parse(line);
      if (event.type === "extension_ui_request" && event.method === "confirm") {
        preview = event.message;
        rpc.child.stdin.write(JSON.stringify({ type: "extension_ui_response", id: event.id, confirmed: true }) + "\n");
      }
      if (event.type === "extension_ui_request" && event.method === "notify") summary = event.message;
      if (event.type === "response" && event.id === "undo") rpc.child.stdin.end();
    }
    await rpc;
    assert.match(preview, /partially-staged\.txt/);
    assert.match(summary, /Restored 2 of 3 checkpointed files/);
    assert.match(summary, /edited-later\.txt.*changed/);
    assert.deepEqual(await readFile(staged), original);
    assert.equal((await git("ls-files", "--stage")).stdout, indexBefore);
    assert.equal(await readFile(later, "utf8"), "simplified 1\n");
    await assert.rejects(readFile(created), { code: "ENOENT" });
  });
});
