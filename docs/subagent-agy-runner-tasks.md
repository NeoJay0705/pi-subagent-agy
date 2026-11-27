# subagent-agy-runner — Tasks

| Task | Owner | Scope | Acceptance |
|---|---|---|---|
| T0 | main | Baseline copy (`upstream-base/`, `extension/`), `UPSTREAM_VERSION`, docs, README, initial commit | Files match the upstream sha256 |
| T1 | subagent | `agents.ts` runner field, `agy-runner.ts`, `index.ts` runner branch, tests | A1 (partial), A2, A3, A4 |
| T2 | subagent | `upstream-check.ts`, session_start hook, test | A1 (final), A5 |
| T3 | subagent | End-to-end run with real pi | A6 |

Order: T0 → T1 → T2 → T3. Each task starts only after the previous one passes acceptance.

## Log
- T0 (main): baseline sha256 matched upstream. Commits 1ff0185, d32b318.
- T1: the first attempt was blocked. Two causes: (1) the design put the prompt last, but agy `-p` takes the next argv (design fixed); (2) the task limit was too strict and blocked pi's own lock file. Main review also found that thinking-only steps were missing from usage. The correction passed A1, A2, A3, and A4; main re-ran both test files. Commit 56298dc.
- T2: passed A5 (unit tests; pi print mode for same/changed/missing). Main verified the real warning in RPC mode (`extension_ui_request` notify, warning) and the absence of a warning in an unchanged control. Commit 0c92798.
- T3: passed A6. Real pi → agy: read/bash/write tool calls, output.txt correct, MARK-7Q2 system prompt marker present, 17 live updates, usage turns=6, cost 0. Temp files cleaned (verified by main).
