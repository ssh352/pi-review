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
| `/simplify [target]` | Four independent reviewers look for reuse, simplification, efficiency, and root-cause improvements. Pi applies the in-scope, behavior-preserving fixes and summarizes skipped suggestions. |
| `/rewind` | Preview and restore the files checkpointed by the latest `/simplify` run with edits in the current session. |

With no target, the review covers the committed branch diff and tracked changes in the working tree. Targets can be a branch, Git revision range, file, directory, GitHub PR number or URL, or GitLab merge request (`!123` or URL). GitHub and GitLab targets require `gh` and `glab` respectively, with access to the target. Findings on remote targets are based on the remote diff. Applying fixes requires matching local files.

`/simplify` saves original file contents before applying fixes through the local Pi file tools. `/rewind` works after resuming the session, preserves the Git index, and skips files whose contents have changed since the checkpointed writes. Checkpoints cover regular file contents and files created by these tools. Shell commands, custom editing backends, and conversation history are outside this coverage.

If you pass a `--tools` allowlist, include `pi_simplify_edit` and `pi_simplify_write` to allow checkpointed fixes. The undo command asks for confirmation in the terminal or through the RPC UI.

Review effort sets the recipe, default finding limit, and the reviewers' thinking level, as in Claude Code. When the model cannot think at the requested level, the review says which level it uses instead: unlike Claude Code, it keeps the requested recipe rather than rewriting the level down.

| Effort | Review recipe | Default limit |
| --- | --- | --- |
| **low** | One pass over the diff hunks, skipping test files. | 4 |
| **medium**, **high** | Eight review angles in one context, with deduplication. | 10 |
| **xhigh** | Ten review angles in one context, followed by a sweep for missed findings. | 15 |
| **max** | Ten review angles delegated to subagents, followed by verification and a sweep. With no subagent tool, Pi runs all angles inline with a deduplication check and a sweep. | 15 |

The command uses the explicit effort, the saved effort, or the session effort, in that order. It falls back to **medium** when the session effort is unavailable, including when the session level is `off` or `minimal`.

Effort and finding-limit choices made in Pi’s terminal UI persist across sessions in `<agent directory>/extensions/ssh352-pi-review/config.json` (`~/.pi/agent/extensions/ssh352-pi-review/config.json` for a default install), written atomically with mode `0600`. It is not a key in Pi’s `settings.json`, and Pi does not load that directory as an extension. Earlier versions kept two files, `effort` and `limit`, in `<agent directory>/ssh352-pi-review/`; those are still read as a fallback and are removed at the first save after upgrading. A saved effort is replaced by the next explicit level but cannot be cleared, and `--max-findings default` clears the saved limit only in the terminal UI: in scripted or other non-terminal sessions it applies to that review alone and the saved limit returns on the next one (the review says so when a value is still stored). The tool path (`pi_review_changes`) uses its own `effort` argument and never reads these files.

`--comment` requests inline GitHub PR comments or one GitLab MR note. `--fix` requests edits in the current working tree. A plain review reports its results in Pi.

Set `PI_REVIEW_REPORT_FINDINGS=1` to enable structured findings by default. You can also enable the `report_findings` tool through Pi’s `--tools` option.

With `pi-subagents` enabled, the foreground review delegates finders, verifiers and the sweep through the manager's structured delegation API. The manager tracks each run, applies its spawn budget, and returns the result to the lead. Children receive the captured diff and read-only tools, including during `--fix`. Extensions can observe these launches through the manager's delegation events.

```text
/code-review
/review max 42 --max-findings 12
/code-review high src/payments --fix
/simplify
```
