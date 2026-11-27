# pi-subagent-agy

A copy of pi's example `subagent` extension that can also dispatch agents to the local Antigravity CLI (`agy`, Gemini subscription). The `subagent` tool interface is unchanged.

## Launch
```bash
PI_SUBAGENT_SRC="/path/to/pi-subagent-agy/extension"
pi --provider anthropic --model claude-opus-5-5 --thinking high \
  -e "$PI_SUBAGENT_SRC/index.ts" \
  --tools +subagent \
  --append-system-prompt "$HOME/.pi/agent/subagent-parent-policy.md"
```

## agy agent definition (`~/.pi/agent/agents/<name>.md`, user scope only)
```markdown
---
name: system-execution-agent-gemini
description: Same role as system-execution-agent, executed by Gemini via agy.
runner: agy
tools: read, bash, edit, write, grep, find, ls
model: gemini-3.8-flash-medium
---

<system prompt body>
```
- `model` is an agy model id (`agy models`). The reasoning level comes from the id suffix.
- `tools` maps as follows: `read`→`read_file`, `bash`→`run_command`, `edit`→`edit_file`, `write`→`write_file`. `grep`/`find`/`ls` need `bash`.
- On every dispatch, the extension writes `~/.gemini/config/agents/pi-<name>.md`. Do not edit that file by hand.
- Agents without `runner` run as normal pi subagents.

## Upstream sync (manual)
At session start, a warning appears when the installed upstream example differs from `upstream-base/`. The warning never blocks use.

To sync:
1. Run `S="$(npm root -g)/@earendil-works/pi-coding-agent/examples/extensions/subagent"`.
2. Run `diff -u upstream-base/index.ts "$S/index.ts"` (and the same for `agents.ts`). This shows the upstream changes only.
3. Apply those changes to `extension/index.ts` and `extension/agents.ts`. Keep the local edits (runner branch, session_start hook, `runner` field).
4. Copy `$S/{index.ts,agents.ts}` to `upstream-base/`, then update `upstream-base/UPSTREAM_VERSION` (`pi --version`).
5. Run the tests in `tests/`, then commit.

## Docs
`docs/subagent-agy-runner-{requirements,design,tasks}.md`

## License
MIT, see `LICENSE`. `extension/index.ts`, `extension/agents.ts`, and `upstream-base/` are derived from pi's example `subagent` extension (MIT, Copyright (c) 2026 Earendil Inc.). See `THIRD_PARTY_NOTICES.md`.
