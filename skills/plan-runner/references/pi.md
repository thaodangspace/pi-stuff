# plan-runner on pi (`pi-interactive-subagents`)

Needs the `pi-interactive-subagents` package and a reachable terminal backend: herdr-core (`hc`),
Rex, or Paseo Terminal. On older installs,
use `hc_subagent` and `hc_subagent_control` in place of the `interactive_*` tools below.
If neither pair is available, `/interactive-subagents` (legacy: `/hc-subagents`) prints the setup steps: show them to the user and stop.

Agents come from `~/.pi/agent/agents/` (user) and `.pi/agents/` (project; needs a trusted project
and confirmation). Use `implementer` for every phase. If it does not exist, use the built-in
`worker` and keep the phase prompt's "Git" and "Report back" blocks verbatim.

| Operation | Do |
|---|---|
| **spawn** | Prefer `subagent` when advertised as the Paseo single-task tool; otherwise use `interactive_subagent`. Call it with `agent: "implementer"`, `task:` the filled phase prompt, `cwd:` repo root, `background: true`. `background: true` returns immediately, lets the user keep chatting with the parent, and gives live Paseo card transcripts when cards are active. Do **not** call `wait` after spawning. Never use `tasks` or `chain` for phases: one writer, one phase. |
| **await** | After a background spawn, end your turn and wait for the completion notification (it includes the `child:` id). Never `sleep` or poll. When it arrives, call `interactive_subagent_control` with `action: "result"`, `id: <child>`, `verbosity: "full"` to fetch the full handoff, then resume the phase loop at step **d**. `verbosity: "full"` is required: `summary` delivers only the child's `## Handoff` section and drops the commands, results, and deviations you must verify (background notifications are summary previews). Use `action: "wait"` only in a headless/automated run with no notification channel or when the user explicitly asks you to block; in that case omit `background: true` (sync) or call `wait` once with `timeoutMs: 1800000` and `verbosity: "full"`. |
| **result** | When a completion notification arrives, fetch the authoritative handoff with `interactive_subagent_control` `action: "result"`, `id: <child>`, `verbosity: "full"` — the notification is only a bounded preview. If the notification says `blocked`, use the blocked row first. `action: "output"` (bounded screen tail) only to see whether files are landing; screen output is lossy and never the result. Do not read the child's session file or `result.json` with shell tools. |
| **follow-up** | If `action: "list"` shows the child still live: `action: "send"`, `id`, `message:` the failure and your diagnosis, `wait: false` so the parent stays responsive; end your turn and wait for the next completion notification. Otherwise spawn a new child with the narrowed fix prompt. |
| **close** | `action: "kill"`, `id` — only after the result is captured (settled children may already be cleaned up). It reclaims the terminal. |
| **blocked** | The notification/status is `blocked`. `action: "attach"`, `id` prints the `hc attach ...` command: give it to the user and ask them to answer the dialog. Never answer it yourself, and do not call `wait` or poll; the background monitor sends the completion notification after the user answers. |
| **final review** | Built-in `reviewer` agent (read-only) with the diff range `git diff <start>..HEAD`. If any phase was security-sensitive, ask it explicitly for a security review: auth, input handling, secrets, shell and network calls. |

Notes:

- While a background phase child runs: do not edit the implementation tree, run the phase gate/commit, or spawn another writer. Answer user questions, adjust plan/spec docs for later phases, and inspect only with `control list`/`output` if the user asks. If the user changes the running phase, wait for its completion notification (or ask before interrupting) and apply the delta with a follow-up or a fresh child.
- With Paseo cards active, `background: true` links the child transcript live in the Paseo UI; with herdr-core or Rex, view the child in its terminal/Rex tab (or `hc attach`) while chatting with the parent.
- `/reload`, a session switch, or a parent restart loses every live child: there is no reattach.
  Resume from the ledger and `git log`, and spawn new children.
- Children inherit the parent's model unless the agent file pins `model:`; the `model` and
  `thinking` parameters override both. Leave them unset unless the user asks.
