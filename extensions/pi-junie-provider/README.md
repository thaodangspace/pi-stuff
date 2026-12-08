# pi-junie-provider

Junie CLI as a model provider inside [pi](https://pi.dev).

Junie models show up in pi's model picker as `junie/<model-id>` and behave like
any other model — streaming text, usage accounting, abort — while the actual
inference is billed to your JetBrains account.

```bash
pi --provider junie --model junie-lite "explain this repo"
```

```
junie  claude-opus-5-5    1M    64K   reasoning
junie  claude-sonnet-5-5  1M    32K   reasoning
junie  gpt-6.2-sol        200K  32K   reasoning
junie  junie-lite         1M    32K   reasoning
...
```

## Why an extension, not a `models.json` entry

Junie CLI has no chat-completions endpoint. It exposes two programmatic
surfaces:

| Surface | What it gives | Verdict |
|---|---|---|
| `junie --task ... --output-format=json-stream` | one JSON object per finished step, no deltas | too coarse |
| `junie --acp=true` | JSON-RPC 2.0 over stdio: streaming `agent_message_chunk`, token usage, `session/set_model` | used here |

This package is therefore a provider extension that speaks the
[Agent Client Protocol](https://agentclientprotocol.com) to a `junie` child
process and maps its notifications onto pi's assistant-stream events.

## Design

```
pi turn ──▶ streamSimple(model, transcript)
              │
              ├─ initialize          { clientCapabilities: {} }
              ├─ session/new         (+ session/set_model, brave_mode=off,
              │                       mcpServers: [pi tools bridge])
              ├─ session/prompt      transcript flattened into one text block,
              │                      attached images as separate `image` blocks
              │     ◀── session/update { agent_message_chunk }  ──▶ text_delta
              │     ◀── session/update { usage_update }         ──▶ usage/cost
              ├─ response { stopReason, usage }
              └─ session/delete      (keeps ~/.junie/sessions clean)
```

Three deliberate choices:

1. **Junie is the model, not an agent.** The client advertises no ACP
   capabilities and the child process runs with `--allowed-tools=`, which
   removes Junie's own file and shell tools. Without that flag Junie happily
   writes files in ACP mode — verified, and the reason the flag is in the
   default args.
2. **One Junie session per pi request.** pi's transcript is the only source of
   truth, so compaction, rewind and fork behave normally. The session is
   deleted afterwards (`JUNIE_ACP_KEEP_SESSIONS=1` keeps it for debugging).
3. **Tool calls are native, through an MCP server this provider owns.** Junie
   has no tool-call channel on the ACP text stream, but `session/new` accepts
   `mcpServers`, so pi's tools are handed to Junie as real functions (see
   *Tools* below). `JUNIE_ACP_TOOLS=text` switches to the older prompt protocol,
   which models follow only about half the time.

## Tools

### Native (default): pi's tools as real functions

```
provider ──session/new {mcpServers:[pi]}──▶ junie
                                              │ spawns src/mcp-bridge.mjs
model ──tools/list──▶ bridge                  │
model ──tools/call──▶ bridge ──calls.jsonl──▶ provider (polls, 40 ms)
                          └── stub result ──▶ junie
provider ──session/cancel──▶ junie            │   (turn ends as `toolUse`)
pi executes the tool ──▶ next request carries `[tool result: read (ok)]`
```

What makes it work, and why each part is there:

- `src/mcp-bridge.mjs` is a stdio MCP server that only *records* calls. It never
  executes anything: it appends `{name, arguments}` to `calls.jsonl` and answers
  with a stub ("pi accepted the call; the result arrives in the next turn").
- Junie gates every MCP call behind `session/request_permission`;
  `approveMcpToolCall` approves exactly `_meta.is_mcp_tool_call` requests whose
  title is `pi/…`, with `allow_once`. Anything else stays refused, so a future
  Junie build that asks to write files or run commands still gets nothing.
- `--allowed-tools` is Junie's allowlist for built-in *and* MCP tools, so it is
  set to exactly `mcp_pi_<tool>,…`. That both unlocks the MCP tools and keeps
  Junie's own file/shell tools off. It is a CLI flag, so the process is
  respawned when a turn offers a tool name it was not started with.
- The provider polls the call log, waits 150 ms of quiet so parallel calls in
  one step are not cut off, then sends `session/cancel`. The turn is reported as
  `toolUse` even though Junie says `cancelled` — the recorded calls are the
  turn's real output, and pi runs them.
- Transcript rendering labels finished work as `[executed tool call: read]` and
  `[tool result: read (ok) - pi already ran this call …]`. Without that, a fresh
  Junie session reads its own previous call as a proposal and re-issues it: a
  `read` loop that burns the step budget.
- `toolChoice: "none"` (summarization and friends) advertises nothing at all: no
  MCP server, no `--allowed-tools` entries.

Measured with `junie-lite`, `claude-haiku-5-5` and `claude-sonnet-5-5` through a
full pi session: **4/4 turns** called `read` for a file question (previously
0–1 of 4), and a two-step "write a file, then read it back" task finished as
`write → read → answer` every time.

The bridge directory (`$TMPDIR/pi-junie-mcp-*`) holds `config.json` and
`calls.jsonl`. `JUNIE_ACP_KEEP_SESSIONS=1` keeps it after the turn for
debugging; otherwise it is removed.

### Prompt protocol (fallback, `JUNIE_ACP_TOOLS=text`)

Still useful when a Junie build rejects `mcpServers`, and it is what the tests
in `test/acp-toolcall.test.ts` cover. pi's tools are rendered into the prompt:

```
[tools]
The caller executes these functions; you cannot run them yourself.
To call one or more, reply with ONLY this block and no other text:
<tool_calls>[{"name":"<function>","arguments":{...}}]</tool_calls>
...
Functions:
- read: Read the contents of a file ...
  parameters: {...}
```

`src/toolcalls.ts` extracts that block from the text stream (tolerating tags
split across ACP chunks, a few JSON shapes, and a per-turn cap of 16 calls) and
`index.ts` turns it into ordinary `toolcall_start` / `toolcall_delta` /
`toolcall_end` events, so pi executes the tool exactly as it would for any
native provider.

**The protocol also goes into Junie's own system prompt.** `junie
--system-prompt` carries the same rules, because a Junie model that reads the
protocol only inside the task text answers "this interface provides no `read`
tool" — Junie's harness wraps every ACP prompt in `<issue_description>` and
injects its own `PROJECT STRUCTURE` listing of the working directory. Moving the
rules to system level helped, but the mode is still a coin flip: measured ~1 of
4 turns before the hardening, ~2 of 4 after, independent of the model.

### Both modes

- There is no tool named `browser`. A skill is prose, not a function; a request
  like "open this URL" only works if a real tool can serve it. With native tools
  the model picks `interactive_subagent` (`hc_subagent` on older installs) or
  `bash` on its own; with the prompt protocol it usually answers that it has no such tool.
- Junie injects its own `PROJECT STRUCTURE` listing of the working directory in
  both modes, so a model that answers path questions from it is answering from a
  stale snapshot; the preambles tell it not to.

## Cost and usage

`usage` comes from Junie's `session/prompt` response (`inputTokens`,
`outputTokens`, `cachedReadTokens`, `cachedWriteTokens`) and the billed amount
from its `usage_update` notification (`cost.totalFromProvider`). Catalog prices
are zero because the money is spent against your JetBrains quota, not per token.

## Images

Two ways an image reaches the model:

1. **Attached** — pi gives the provider image blocks for pasted attachments
   and `@image.png` references. `buildPrompt` mirrors them as ACP `image`
   content blocks after the text, newest four by default, and tells the model in
   the text that they are attached.
2. **Named by path** — with the prompt protocol the provider cannot rely on the
   model calling `read`, and `--allowed-tools` removes Junie's own file reader
   (native mode calls pi's `read` instead). A prompt like "look at ./shot.png" would
   therefore get "no image-reading tool is available". To avoid that,
   `attachReferencedImages` scans the *last user turn* for tokens ending in
   `.png/.jpg/.jpeg/.gif/.webp/.bmp`, resolves them against pi's cwd, reads at
   most three files (≤10 MiB each, skipping missing or oversized ones) and
   sends them as image blocks with a note naming them. It does nothing when the
   turn already carried an attachment, so nothing is attached twice.

Note that this reads local files the user named in the prompt, which is the
same trust boundary as pi's own `read` tool. Disable it with
`JUNIE_ACP_ATTACH_IMAGES=off`.

Images inside tool results are forwarded the same way as attachments (they were
previously replaced by a `[image ...]` placeholder, so the model answered "I
can't see any image").

## Install

```bash
# local path, no publish needed
pi install /path/to/pi-junie-provider
# or for one run
pi -e /path/to/pi-junie-provider
```

In `pi-stuff` this package lives under `extensions/` and is symlinked by
`./setup.sh` into `~/.pi/agent/extensions/`; there is no `settings.json` entry
to maintain.

Refresh a running pi with `/reload`.

The extension needs no npm dependencies at runtime: `@earendil-works/pi-ai` and
`@earendil-works/pi-coding-agent` are host-provided `peerDependencies`. The
`node_modules` directory in this checkout only exists so `npm run typecheck`
works locally.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `JUNIE_BIN` | `junie` | Junie executable |
| `JUNIE_ACP_ARGS` | — | Extra CLI args, space separated |
| `JUNIE_ACP_TOOLS` | `native` | `native` hands pi's tools to Junie over MCP; `text` uses the prompt protocol (see *Tools*) |
| `JUNIE_ACP_CWD` | pi cwd | Where Junie runs; Junie cannot read it anyway |
| `JUNIE_ACP_BRAVE` | `off` | `brave_mode` for the session: `off`, `auto`, `on` |
| `JUNIE_ACP_TOOL_AUTHORITY` | unset | `off` drops the tool `--system-prompt` (see *Tools*) |
| `JUNIE_ACP_KEEP_SESSIONS` | unset | `1` keeps Junie sessions and the MCP bridge directory instead of deleting them |
| `JUNIE_ACP_ATTACH_IMAGES` | unset | `off` disables reading images named by path in the last user turn |
| `JUNIE_ACP_DEBUG` | unset | `1` forwards Junie stderr and unexpected ACP updates to stderr |
| `JUNIE_MODELS` | built-in list | Comma separated model ids to expose |
| `JUNIE_MODELS_JSON` | unset | Full catalog override (JSON array of model definitions) |

Auth is whatever the Junie CLI already uses — JetBrains account, `JUNIE_API_KEY`,
or BYOK keys. Nothing is stored by this extension.

### Picking the Junie model

The pi model id *is* the Junie model id, so `/model junie/claude-opus-5-5`
selects Claude Opus 5.5 inside Junie. Junie then resolves it to its own backend
(for example `junie-lite` currently routes to `gpt-6-luna`).

Discover what your account can use:

```bash
junie --task "hi" --output-format=json-stream --max-steps=1 | tail -1   # llmUsage[0].model
grep -o 'available=[^ ]*' ~/.junie/logs/*.log | tail -1                  # full catalog
```

## Commands

`/junie-status` — process state, working directory, tool mode (and the MCP
tools the running process is allowed to call), exposed model count.

## Tests

```bash
node test/acp-smoke.ts                    # real ACP roundtrip, asserts a reply
JUNIE_SMOKE_MODEL=claude-sonnet-5-5 node test/acp-smoke.ts
JUNIE_ACP_DEBUG=1 node test/acp-smoke.ts  # show Junie stderr
npm test                                  # unit, MCP bridge and fake-ACP tests, no Junie needed
```

The smoke test exits 0 with `SKIP:` when Junie is missing or not authenticated.

## Caveats

- Junie pads coding-flavoured answers with `Changes` / `Verification` sections
  in its own TUI; the prompt preamble asks it not to, and it mostly complies.
- Native tool calls depend on ACP behaviour that Junie does not guarantee: an
  `mcpServers` entry, a `session/request_permission` before each call, and a
  `session/cancel` that ends the turn. If a build changes any of that, set
  `JUNIE_ACP_TOOLS=text` and the provider falls back to the prompt protocol.
- Thinking blocks appear only if Junie emits `agent_thought_chunk`; current
  builds rarely do, so pi's thinking display stays empty even for reasoning
  models.
- Image files are not fetched by tool calls: images named by path in the last
  user turn are read by the extension itself and attached (see *Images*); other
  paths, and anything older than the last turn, still need `@path` or a paste.
- Everything is serialized through one Junie process per pi process. Two
  parallel pi requests (for example compaction during a turn) queue up rather
  than run concurrently.
- ACP is not a stability-guaranteed surface of Junie CLI. Verified against
  Junie **26.11.3 (4171.7)**; `sessions/*`, `_auth/*` and `providers/*` method
  names come from that build.
