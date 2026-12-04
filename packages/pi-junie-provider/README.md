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
              ├─ session/new         (+ session/set_model, brave_mode=off)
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
3. **No tool calls.** A Junie model emits text (and thinking, when Junie
   streams it). It cannot call pi's tools; pi never sees a `toolCall` block. Use
   a normal provider when you need pi's agent loop, or the `junie` CLI directly
   when you want Junie's own agent loop.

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
2. **Named by path** — the provider never emits `toolCall` blocks, so pi's
   `read` tool is never invoked on the model's behalf, and `--allowed-tools=`
   removes Junie's own file reader. A prompt like "look at ./shot.png" would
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

In `pi-stuff` this package is registered by `./setup.sh`, which lists every
directory under `packages/` in `~/.pi/agent/settings.json`.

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
| `JUNIE_ACP_CWD` | pi cwd | Where Junie runs; Junie cannot read it anyway |
| `JUNIE_ACP_BRAVE` | `off` | `brave_mode` for the session: `off`, `auto`, `on` |
| `JUNIE_ACP_KEEP_SESSIONS` | unset | `1` keeps Junie sessions instead of deleting them |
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

`/junie-status` — process state, working directory and exposed model count.

## Tests

```bash
node test/acp-smoke.ts                    # real ACP roundtrip, asserts a reply
JUNIE_SMOKE_MODEL=claude-sonnet-5-5 node test/acp-smoke.ts
JUNIE_ACP_DEBUG=1 node test/acp-smoke.ts  # show Junie stderr
npm test                                  # transcript unit tests, no Junie needed
```

The smoke test exits 0 with `SKIP:` when Junie is missing or not authenticated.

## Caveats

- Junie pads coding-flavoured answers with `Changes` / `Verification` sections
  in its own TUI; the prompt preamble asks it not to, and it mostly complies.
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
