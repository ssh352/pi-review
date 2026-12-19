# @ssh352/pi-review

Review code and apply behavior-preserving cleanups inside Pi. The extension uses the model selected in your Pi session for all reviewers. Requires Pi 1.6 or later with Git available.

```sh
pi install npm:@ssh352/pi-review
```

To use a local checkout, set this extension’s source in Pi’s `packages` settings to the absolute path of the checkout. Reload Pi to use it.

## Commands

| Command | Behavior |
| --- | --- |
| `/code-review [low\|medium\|high\|xhigh\|max] [target] [--max-findings n\|all\|default] [--fix] [--comment]` | Review changes and report findings with file, line, and concrete evidence. |
| `/review` | Alias for `/code-review`, with identical arguments and preferences. |
| `/review-agents` | Inspect a running background review in the terminal. |
| `/simplify [target]` | Four independent reviewers look for reuse, simplification, efficiency, and root-cause improvements. Pi applies the in-scope, behavior-preserving fixes and summarizes skipped suggestions. |
| `/rewind` | Preview and restore the files checkpointed by the latest `/simplify` run with edits in the current session. |

With no target, the review covers the committed branch diff and tracked changes in the working tree. Targets can be a branch, Git revision range, file, directory, GitHub PR number or URL, or GitLab merge request (`!123` or URL). GitHub and GitLab targets require `gh` and `glab` respectively, with access to the target. Findings on remote targets are based on the remote diff. Applying fixes requires matching local files.

Use `/simplify --staged "src/my file.js"` to review a staged path. Single quotes and backticks also work. Empty backticks stop the command. Omit the target to clean up the whole diff.

`/simplify` saves original file contents before applying fixes through the local Pi file tools. `/rewind` works after resuming the session, preserves the Git index, and skips files whose contents have changed since the checkpointed writes. Checkpoints cover regular file contents and files created by these tools. Shell commands, custom editing backends, and conversation history are outside this coverage.

If you pass a `--tools` allowlist, include `pi_simplify_edit` and `pi_simplify_write` to allow checkpointed fixes. The undo command asks for confirmation in the terminal or through the RPC UI.

Review effort sets the recipe, default finding limit, and the reviewers' thinking level, as in Claude Code. Pi keeps the requested recipe even when the model uses a different thinking level. Explicit effort settings skip the thinking fallback notice.

| Effort | Review recipe | Default limit |
| --- | --- | --- |
| **low** | One pass over the diff hunks, skipping test files. | 4 |
| **medium**, **high** | Eight review angles in one context, with deduplication. | 10 |
| **xhigh** | Ten review angles in one context, followed by a sweep for missed findings. | 15 |
| **max** | Delegate ten review angles, verify each deduplicated candidate independently, then ask a fresh reviewer to sweep for missed findings. | 15 |

The command uses the explicit effort, the saved effort, or the session effort, in that order. It falls back to **medium** when the session effort is unavailable, including when the session level is `off` or `minimal`.

Effort and finding-limit choices made in Pi’s terminal UI persist across sessions in `<agent directory>/extensions/ssh352-pi-review/config.json` (`~/.pi/agent/extensions/ssh352-pi-review/config.json` for a default install), written atomically with mode `0600`. It is not a key in Pi’s `settings.json`, and Pi does not load that directory as an extension. Earlier versions kept two files, `effort` and `limit`, in `<agent directory>/ssh352-pi-review/`; those are still read as a fallback and are removed at the first save after upgrading. A saved effort is replaced by the next explicit level but cannot be cleared, and `--max-findings default` clears the saved limit only in the terminal UI: in scripted or other non-terminal sessions it applies to that review alone and the saved limit returns on the next one (the review says so when a value is still stored). The tool path (`pi_review_changes`) uses its own `effort` argument and never reads these files.

`--comment` requests inline GitHub PR comments or one GitLab MR note. `--fix` requests edits in the current working tree. A plain review reports its results in Pi.

Set `PI_REVIEW_REPORT_FINDINGS=1` to enable structured findings by default. You can also enable the `report_findings` tool through Pi’s `--tools` option.

Built-in reviewers use read-only tools. When the session enables `bash`, only the built-in lead gets shell access for `--fix` on any target or `--comment` on a pull or merge request. External subagent profiles retain their own tool restrictions.

Omitting `bash` from `--tools` also disables Git history lookups, JavaScript syntax checks, and GitHub PR file reads for built-in reviewers. Include `grep` to keep file search available without Bash.

## Review activity

In Pi's terminal, a standard read-only review runs in the background. You can continue chatting with the same model. One status line shows the running agent count, current phase, tool calls, elapsed time and cumulative tokens, including cached input. The report appears in the same session and repeats any notices about reused effort or finding limits. Review usage is recorded with the report and may be absent from Pi's chat footer.

While a background review runs, press **←** at an empty prompt, use **Alt+A**, or run `/review-agents` to open the local review agents. Use **↑/↓** to select an agent and **Enter** to view recent tools and results. Press **f** to follow the selected agent’s live output. Type a message and press **Enter** to send it to that reviewer only. The message waits for the next turn and appears in the transcript when the reviewer receives it. The final report flags any messages still queued when the review ends. **Ctrl+B** returns to the list. **Esc** goes back or closes the list.

In the list or details, press **x** to stop the selected agent. Stopping a child lets the lead continue and flags the interrupted assignment in the report. Stopping the lead ends the review. To stop all review agents from the task view, press **Ctrl+X Ctrl+K** twice within three seconds. Each chord allows three seconds between keys. An unrecognized second key cancels the chord without running its standalone action. If **Ctrl+X** times out, a cancellation notice appears and **Ctrl+K** resumes cutting text from the cursor to the end of the draft. On narrow terminals the shortcut may be hidden. When the review ends, the inspector closes and the report or diagnostic stays in the conversation. Pi runs one background review per session. Reloading, leaving the session or switching conversation branches stops it.

For `/code-review max` and `/review max`, the lead decides when to delegate and how to group the ten review angles. The agent count includes the lead, so you may see one agent while it gathers context. Each delegated reviewer has its own conversation and read-only tools. The default limit of 15 applies to reported findings. Later file reads see the current working tree, so edits made during a review can differ from the captured diff.

Built-in review and cleanup tasks share a limit of 20 concurrent subagents per Pi session. The lead does not use a slot. Structured reviews divide large verification passes into batches of up to 20. Pi rejects excess launches immediately and reports them as failed reviewer attempts or incomplete stages in structured results.

The built-in review lead receives pasted images and companion `@file` attachments. It can pass relevant excerpts or descriptions to individual reviewers. Pi's terminal pastes screenshots as temporary file paths, so keep the `read` tool enabled for those images.

Scripted reviews, `--fix`, `--comment` and reviews run directly by the session agent stay in the foreground. Expand foreground tool output with **Ctrl+O**.

`/simplify` asks `pi_review_changes` to run four built-in cleanup reviewers without a finding limit. If that tool is disabled, the session agent covers all four angles inline. In both modes the session agent applies fixes with checkpointed tools. Use `/code-review` to look for correctness bugs.

Built-in reviews run independently of `pi-subagents` and its session-wide spawn budget. Reviews running directly in the session with `report_findings` enabled or `pi_review_changes` disabled can still use an active session subagent tool. Without one they run inline.

```text
/code-review
/review max 42 --max-findings 12
/code-review high src/payments --fix
/simplify
```

## Releases

After tests pass on `main`, GitHub Actions checks every commit since the latest npm release. A `feat:` commit triggers a minor release. A `fix:` or `perf:` commit triggers a patch release. Minor takes precedence. Scopes and leading emoji work, including `🐛 fix(worker): …`. Other commit types alone skip publication.

A breaking change marked with `!` or a `BREAKING CHANGE:` footer pauses automatic releases. To release it, commit a higher stable version in `package.json` and push to `main`.

The workflow commits automatic version bumps to `main`, tags `vX.Y.Z`, and publishes the tagged commit using npm trusted publishing. Pull the version commit before your next push. If publishing fails after tagging, rerun the failed job in GitHub Actions to retry that version.
