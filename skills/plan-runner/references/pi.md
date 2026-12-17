# plan-runner on pi (`pi-interactive-subagents`)

Needs the `pi-interactive-subagents` package and a reachable herdr-core (`hc`) socket. On older installs,
use `hc_subagent` and `hc_subagent_control` in place of the `interactive_*` tools below.
If neither pair is available, `/interactive-subagents` (legacy: `/hc-subagents`) prints the setup steps: show them to the user and stop.

Agents come from `~/.pi/agent/agents/` (user) and `.pi/agents/` (project; needs a trusted project
and confirmation). Use `implementer` for every phase. If it does not exist, use the built-in
`worker` and keep the phase prompt's "Git" and "Report back" blocks verbatim.

| Operation | Do |
|---|---|
| **spawn** | Prefer `subagent` when advertised as the Paseo single-task tool; otherwise use `interactive_subagent`. Call it with `agent: "implementer"`, `task:` the filled phase prompt, `cwd:` repo root, `timeoutMs: 1800000` (the maximum), `verbosity: "full"`. `full` is required: `summary` delivers only the child's `## Handoff` section and drops the commands, results, and deviations you must verify. Leave `background` unset unless you want the turn back (long phase, user chatting). Never use `tasks` or `chain` for phases: one writer, one phase. |
| **await** | A sync call returns the result. If it returns `timeout`, or you started it with `background: true`, call `interactive_subagent_control` with `action: "wait"`, `id`, `timeoutMs: 1800000`, `verbosity: "full"`. Never `sleep` in a loop. |
| **result** | If the result was not delivered: `interactive_subagent_control` `action: "result"`, `id`, `verbosity: "full"`. `action: "output"` (bounded screen tail) only to see whether files are landing. Do not read the child's session file or `result.json` with shell tools. |
| **follow-up** | If `action: "list"` shows the child still live: `action: "send"`, `id`, `message:` the failure and your diagnosis (it waits for the new turn by default). Otherwise spawn a new child with the narrowed fix prompt. |
| **close** | `action: "kill"`, `id` — only after the result is captured. It reclaims the terminal. |
| **blocked** | The status is `blocked`. `action: "attach"`, `id` prints the `hc attach ...` command: give it to the user and ask them to answer the dialog. Never answer it yourself. Then `wait` again. |
| **final review** | Built-in `reviewer` agent (read-only) with the diff range `git diff <start>..HEAD`. If any phase was security-sensitive, ask it explicitly for a security review: auth, input handling, secrets, shell and network calls. |

Notes:

- `/reload`, a session switch, or a parent restart loses every live child: there is no reattach.
  Resume from the ledger and `git log`, and spawn new children.
- Children inherit the parent's model unless the agent file pins `model:`; the `model` and
  `thinking` parameters override both. Leave them unset unless the user asks.
