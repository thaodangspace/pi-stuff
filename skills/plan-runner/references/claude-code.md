# plan-runner on Claude Code

Subagents are defined in `~/.claude/agents/` (user) and `.claude/agents/` (project). Use
`implementer` for every phase. If it does not exist, use `general-purpose` and keep the phase
prompt's "Git" and "Report back" blocks verbatim: they are the only contract that child has.

| Operation | Do |
|---|---|
| **spawn** | `Agent` tool: `subagent_type: "implementer"`, `description: "Phase <N>: <short title>"`, `prompt:` the filled phase prompt. Do not set `isolation` (the phase must land in this working tree). Do not set `model` (the agent file pins it). |
| **await** | If the call returns the child's report, that is the result. If it returns at once with an agent id (background run), end your turn and wait for the completion notification. Never `sleep`, never poll, never read the child's transcript files. |
| **follow-up** | `SendMessage` to the child's id or name with the exact failing command, the assertion text, and your diagnosis. Its context is intact, so this is cheaper than a new child. Spawn a new child only when the old one ran out of context or went off scope. |
| **close** | Nothing to do: the child ends when it returns its report. If a background child is stuck, stop it with `TaskStop`. |
| **blocked** | The child reports a denied or pending tool call. Tell the user the exact command and that they can approve it or add an allow rule (`/permissions` or settings). Never approve it yourself. Then follow up or re-dispatch. |
| **final review** | Spawn `architect` (it has no Edit/Write tools) with `Do: review git diff <start>..HEAD for regressions and missing tests` and `Return: review findings — bug, path:line, why it matters, suggested fix; no plan`. If any phase was security-sensitive, also run the `security-review` skill. |

Notes:

- The `implementer` agent already says "Do not commit unless explicitly told to" and returns
  **Changed / Deviations / Verification / For test-runner / Security-sensitive**. The phase
  prompt's "Report back" block adds the API surface and carry-forward facts on top.
- Do not ask the child to run the full suite: per-phase gates stay narrow; the full sweep is yours
  after the last phase.
