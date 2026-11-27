# subagent-agy-runner — Requirements

## Goal
Let pi's `subagent` tool dispatch selected agents to the local Antigravity CLI (`agy`, Gemini subscription) instead of a child `pi` process, without changing the `subagent` call interface.

## Background (verified)
- Current loading: `pi ... -e "$(npm root -g)/@earendil-works/pi-coding-agent/examples/extensions/subagent/index.ts" --tools +subagent --append-system-prompt ~/.pi/agent/subagent-parent-policy.md`.
- The example extension spawns `pi --mode json -p --no-session --model <m> --tools <t> --append-system-prompt <body> "Task: ..."`.
- pi has no Gemini subscription provider. `agy` (v1.5.18) is an agent, not a model API.
- `agy -p --output-format stream-json` emits `init`, `step_update` (text deltas, tool name/params/output, per-step usage), `result`.
- agy custom agents in `~/.gemini/config/agents/*.md` are found from any cwd. Frontmatter `tools: [read_file, run_command, edit_file, write_file]` restricts the model to those tools plus `manage_task`. The body is used as the system prompt.
- `agy --settings` rejects unknown keys. agy has no CLI flag for an appended system prompt.

## Requirements
- R1: Copy `examples/extensions/subagent/{index.ts,agents.ts}` to `extension/` of this repo (`pi-subagent-agy`, a git repo). The launch command changes only `PI_SUBAGENT_SRC` to that directory.
- R2: The `subagent` tool interface is unchanged (`agent`, `task`, `tasks`, `chain`, `cwd`, `agentScope`, `confirmProjectAgents`).
- R3: A pi agent file with `runner: agy` is dispatched to agy. In the given `cwd`, run `agy -p "Task: <task>" --output-format stream-json --dangerously-skip-permissions --agent pi-<name> --model <model>` (the prompt must follow `-p` immediately). The flag makes headless runs never wait for approval, like pi tools, without depending on the user's agy settings. `model` is an agy model id (for example `gemini-3.8-flash-medium`). The reasoning level comes from the model id suffix. Agents without `runner` behave exactly as now.
- R4: Tool mapping for `runner: agy`: `read`→`read_file`, `bash`→`run_command`, `edit`→`edit_file`, `write`→`write_file`. `grep`/`find`/`ls` are covered by `run_command` and are allowed only when `bash` is also listed. Otherwise the dispatch fails with a clear error.
- R5: The agent body becomes the agy agent's system prompt. Before each dispatch, write it to `~/.gemini/config/agents/pi-<name>.md`. Write it every time, atomically (temp file and rename). Keep agy's default prompt components. Only user-scope agents (`~/.pi/agent/agents`) support `runner: agy`. A project-scope agent with `runner: agy` fails with a clear error.
- R6: Return the final text and token usage (cost = 0). Stream each step (text and tool calls) live in the existing renderer.
- R7: Abort (Ctrl+C) terminates the agy child process and all of its descendant processes. agy commands run in their own session, and they survive the death of agy (verified).
- R8: Fail fast with a clear error when `agy` is missing, `model` is missing, or agy exits with a non-success result.
- R9: Upstream update detection. At session start, compare the installed upstream example files with `upstream-base/` (snapshot taken at copy time, plus `UPSTREAM_VERSION`). If they differ, show a warning notification only. Detection never blocks loading or dispatch. Any detection error (missing path, unreadable file) is ignored silently.
- R10: Upstream sync is manual, with no script. Diff `upstream-base/` against the new upstream, apply the upstream changes to `extension/`, then replace `upstream-base/` and `UPSTREAM_VERSION`. The procedure is documented in `README.md`.

## Accepted differences from pi subagents
- agy adds `manage_task` (background command management).
- agy may inject global rules (`~/.gemini/GEMINI.md`).
- `read_file` tool output in the stream is a summary, not the file content.
- Cost is not reported (subscription).
