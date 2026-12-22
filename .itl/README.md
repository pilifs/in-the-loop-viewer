# Record work with itl

`tools/itl` records commands in a private history on this machine. Use it when a result is worth finding again: the checks behind a change, an experiment, another agent's run. It is optional, and no build or test needs it.

The program's help and hints say `itl`. Here you type `tools/itl`, from the root of the checkout.

| To | Run |
|---|---|
| Record a command | `tools/itl run --label "unit tests" -- npm test` |
| Add a command to the same session | `tools/itl run --session SESSION --label "types" -- npm run typecheck` |
| See recent sessions and how they ended | `tools/itl sessions` |
| Open one session or command | `tools/itl show ID`, or `tools/itl show` for the latest session |
| Link a command to the commit it supports | `tools/itl link --invocation INVOCATION HEAD` |
| See what supports a commit | `tools/itl why HEAD` |
| Take back a link | `tools/itl withdraw ASSERTION` |

Each recorded command is an *invocation*. A *session* groups the ones that belong together. `run` prints both IDs first. The command then behaves as usual and keeps its exit status. Recording adds less than a tenth of a second.

`link` and `why` print the *assertion* ID of each link. A link you take back stays listed as withdrawn.

- **Link once the commit is final.** Rewriting a commit gives it a new ID, and the link stays with the old one.
- **Look where it ran.** Each checkout has its own history.
- **An exit status is not a verdict.** `Exit(0)` means the command succeeded, not that the change is right.

## Record an agent's run

For a run without a conversation, `--tools` also records which tools the agent used and whether each one succeeded. The agent's output still appears as usual.

```sh
tools/itl run --tools claude --label "review" -- claude -p "PROMPT" --output-format stream-json --verbose
tools/itl run --tools codex --label "review" -- codex exec --json "PROMPT"
tools/itl run --tools agy --label "review" -- agy -p "PROMPT" --output-format stream-json
tools/itl show --tools
```

## Record a result from a script

```sh
echo '[{"source": "viewer/cards", "key": "2026-12-22/1", "kind": "CardsDrawn", "version": 1, "inputs": ["INVOCATION"], "data": {"count": 12}}]' | tools/itl events append
tools/itl events --from INVOCATION
```

`inputs` lists the IDs of the commands or earlier events this result came from. Use `[]` if there are none. `events --from` finds the result again from any of them.

`source` and `key` together name one occurrence. Sending the same event again adds nothing. Other content under the same name is refused with exit status 5.

## What it keeps

It keeps the start time, the exit status, commit IDs, the label, and whether the program was Claude, Codex or something else. It doesn't keep the command line, output, environment or file contents. Labels and event data are stored word for word, so keep secrets and private details out of them.

The history is in `~/.local/state/itl`, outside the project. Never commit, upload or publish it or a copy of it.

## If it doesn't record

- **`capture gap (…), continuing without recording`**: your command ran but left no record. If the reason is "Read-only file system" or "Permission denied", your sandbox can't write to `~/.local/state/itl`. Ask the user to allow that folder. Don't move the history.
- **`skipped launch`**: your command did not run. With `--tools`, a command only starts if it can be recorded.
- **`no readable Git worktree`**: you are outside the project.

For everything else, run `tools/itl help`.
