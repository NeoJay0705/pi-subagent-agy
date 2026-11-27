# subagent-agy-runner — Design

Requirements: `docs/subagent-agy-runner-requirements.md` (R1–R10).

## Layout
```
pi-subagent-agy/
├── extension/
│   ├── index.ts           upstream copy + 2 edits: (1) runner branch in runSingleAgent, (2) session_start upstream check
│   ├── agents.ts          upstream copy + `runner` field
│   ├── agy-runner.ts      new: validation, agy agent file write, spawn, event conversion, abort with descendant cleanup
│   └── upstream-check.ts  new: hash compare against upstream-base/, never throws
├── upstream-base/         index.ts, agents.ts, UPSTREAM_VERSION (snapshot of the upstream example)
├── tests/                 plain `node <file>.ts` scripts (Node 22 runs .ts directly)
└── docs/
```
pi aliases `@earendil-works/*` imports for extensions loaded from any path (`dist/core/extensions/loader.js`), so the copy works outside node_modules.

## External interface: agy 1.5.18 (verified)
- Command: `agy -p "Task: <task>" --output-format stream-json --dangerously-skip-permissions --agent pi-<name> --model <model>`, cwd = dispatch cwd. `-p` takes the NEXT argv as the prompt, so the prompt must follow `-p` immediately (exit 2 otherwise; found in T1).
- stdout NDJSON events (only the fields used):
  - `{"event":"init", ...}`: ignored.
  - `{"event":"step_update","step_update":{step_index, state:"ACTIVE"|"DONE", step_type, text_delta?, tool_name?, tool_info?:{name, parameters, output?}, usage?:{input_tokens, output_tokens, thinking_tokens, cache_read_tokens, total_tokens}}}`
    - `step_type:"agent_response"`: `text_delta` chunks accumulate per `step_index`. `DONE` carries usage.
    - `step_type:"tool"`: `ACTIVE` carries name and parameters. `DONE` carries `output` (may be a summary, for example `read_file` gives "1 lines, 6 bytes").
  - `{"event":"result","result":{status:"SUCCESS"|"ERROR", response, error?, usage, finished_reason?}}`
- Exit code: 0 on success, 1 on error (unknown model, unknown agent). stderr repeats the error.
- Custom agent file: `~/.gemini/config/agents/<name>.md`. YAML frontmatter `name`, `description`, `tools: [..]`, then a body whose H1 is followed by the system prompt. It is discovered from any cwd. The `tools` list restricts the model to those tools plus `manage_task`. Default prompt components are kept (no `excludeDefaultComponents`).
- On SIGTERM or SIGINT, agy exits, but commands started by `run_command` keep running (own session/pgid, reparented to PID 1).

## agy-runner.ts
It has no runtime import from pi packages (type-only imports allowed), so tests can run it with plain node.

1. `validateAgyAgent(agent)` → error string | null:
   - `agent.source !== "user"` → error (R5).
   - Missing `model` → error (R8).
   - The name must match `/^[A-Za-z0-9_-]+$/`.
   - Tool mapping (R4): `read`→`read_file`, `bash`→`run_command`, `edit`→`edit_file`, `write`→`write_file`. `grep`/`find`/`ls` require `bash`. Any other tool name → error. If `tools` is undefined, map the pi default set `read, bash, edit, write`.
2. `buildAgyAgentFile(agent)` → string. Frontmatter values are JSON-encoded (valid YAML): `name: "pi-<name>"`, `description: <json>`, `tools: [<json>,...]` (deduplicated), then `# pi-<name>` and the agent body.
3. `writeAgyAgentFile(content, name, dir = ~/.gemini/config/agents)`: mkdir -p, write `<file>.tmp-<pid>-<rand>`, rename over the target. Runs on every dispatch.
4. `runAgyAgent(...)` returns the same `SingleResult` shape as `runSingleAgent`:
   - Events → `Message[]` (the same rendering as pi child `message_end`):
     - Every `agent_response` `DONE` adds its usage (input, output, cacheRead; cost 0) and increments turns, including thinking-only steps without text. Only steps with non-empty accumulated text push an assistant message `[text]`.
     - `tool` `ACTIVE` → assistant message with one `toolCall` (id = `agy-<step_index>`). The display name is mapped back (`run_command`→`bash` {command}, `read_file`/`view_file`→`read` {path}, `edit_file`/`replace_file_content`→`edit` {path}, `write_file`/`write_to_file`→`write` {path}). Other tools keep their raw name and parameters.
     - `tool` `DONE` → `toolResult` message `{toolCallId, toolName, content:[{type:"text", text: output}], isError:false}`.
     - `result`: `SUCCESS` → completed. If no assistant text exists, push `response` as the final assistant message. `ERROR` → failed with `errorMessage = result.error`.
     - Non-JSON or unknown lines are ignored. stderr is collected.
   - Status precedence is the same as upstream: aborted → spawn error → signal → non-zero exit (`errorMessage ||=`) → result status.
   - Abort (R7): snapshot all descendants of the agy pid from `/proc/*/stat` (ppid tree), SIGTERM agy and the descendants, then SIGKILL survivors after 5 s.
   - Normal completion does not kill descendants, which matches pi's own behavior.
5. The validation error or a write error returns a failed `SingleResult` before spawning.

## index.ts edits (minimal)
- `runSingleAgent`: right after the "Unknown agent" check, add `if (agent.runner === "agy") return runAgyAgent(...)`.
- Factory: `pi.on("session_start", ...)` calls `checkUpstream()`. If the result is "changed", call `ctx.ui.notify(<message>, "warning")`. Everything is inside try/catch.

## agents.ts edit
`AgentConfig.runner?: "agy"`. It is parsed from frontmatter `runner` when it is the string `"agy"`. Other values → undefined, which means the pi runner.

## upstream-check.ts
`checkUpstream(baseDir, installedDir?)` → `"same" | "changed" | "unknown"`. It never throws.
- `installedDir` defaults to `<pi package root>/examples/extensions/subagent`. The package root is found by walking up from `realpath(process.argv[1])` to the `package.json` with name `@earendil-works/pi-coding-agent`.
- It compares the sha256 of `index.ts` and `agents.ts` with `upstream-base/`. Any error → `"unknown"` (no notification).

## Acceptance
| ID | Check | Requirement |
|---|---|---|
| A1 | `diff upstream-base/ extension/` shows only the runner branch, the session_start hook, the imports, and the `runner` field | R2, R3 (pi path unchanged) |
| A2 | The generated agy agent file content is exact for a sample agent | R4, R5 |
| A3 | Validation errors (project scope, missing model, grep without bash) and an agy `ERROR` result (bad model) give clear `errorMessage` | R8 |
| A4 | Abort during `sleep` via run_command: agy and the sleep process are gone | R7 |
| A5 | `changed` when the base differs, `unknown` for a missing installed path, and no throw | R9 |
| A6 | Real `pi -p --mode json -e extension/index.ts --tools +subagent` dispatches an agy agent that reads a file, runs a command, and writes a file. The output contains the body's marker, and the details have the step messages and usage | R3–R6 |
