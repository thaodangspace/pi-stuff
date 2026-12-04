# junie-openai

Serve the [Junie CLI](https://junie.jetbrains.com) behind an OpenAI-compatible
HTTP API. Any client that speaks `/v1/chat/completions` can then talk to Junie
models — billed to your JetBrains account, no API key of your own.

```bash
go build -o junie-openai .
./junie-openai                      # http://127.0.0.1:8788

curl -s localhost:8788/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"claude-sonnet-5-5","messages":[{"role":"user","content":"hi"}]}'
```

```
{"id":"chatcmpl-…","object":"chat.completion","model":"claude-sonnet-5-5",
 "choices":[{"index":0,"message":{"role":"assistant","content":"Hi! How can I help?"},
 "finish_reason":"stop"}],
 "usage":{"prompt_tokens":1842,"completion_tokens":167,"total_tokens":12487},
 "junie_cost":{"amount":0,"currency":"USD"}}
```

## Why a proxy

Junie has no chat endpoint. It exposes two programmatic surfaces:

| Surface | What it gives | Verdict |
|---|---|---|
| `junie --task … --output-format=json-stream` | one JSON object per finished step | too coarse to stream |
| `junie --acp=true` | JSON-RPC 2.0 over stdio: `agent_message_chunk` deltas, token usage, `session/set_model` | used here |

So this is a thin translator: one HTTP request → one ACP turn → SSE deltas.

```
POST /v1/chat/completions
   │  messages[]  ──flatten──▶  one prompt (text + image blocks)
   ▼
initialize → session/new → session/set_model → session/prompt
   ▲                                              │
   └── session/update { agent_message_chunk } ◀────┘   → SSE delta
   └── session/update { usage_update }         ◀────┘   → usage / junie_cost
                                          session/delete
```

Three deliberate choices, same as `pi-junie-provider`:

1. **Junie is the model, not an agent.** The child runs with `--allowed-tools=`
   (empty), so Junie's file and shell tools are gone, and the client advertises
   no ACP capabilities. Nothing on disk can be touched through this API.
2. **One Junie session per request.** The request body is the only source of
   truth, so rewind/fork/compaction on the client side behave normally. The
   session is deleted afterwards (`-keep-sessions` keeps it for debugging).
3. **Text out, tool calls by prompt shim.** Junie's ACP stream carries text
   only, so the request's `tools` array is rendered into the prompt as a strict
   protocol and parsed back into real OpenAI `tool_calls`. See
   [Tool calling](#tool-calling).

## Endpoints

| Method | Path | Notes |
|---|---|---|
| `POST` | `/v1/chat/completions` | `stream: true` for SSE, `stream_options.include_usage` for the usage chunk |
| `GET` | `/v1/models` | Advertised Junie model ids |
| `GET` | `/v1/models/{id}` | One model |
| `GET` | `/healthz` | Liveness + whether the Junie process is up |

Set `-api-key` (or `JUNIE_OPENAI_API_KEY`) to require
`Authorization: Bearer <key>`.

## Use it from pi

`~/.pi/agent/models.json`:

```json
{
  "providers": {
    "junie-proxy": {
      "baseUrl": "http://127.0.0.1:8788/v1",
      "api": "openai-completions",
      "apiKey": "dummy",
      "models": [{ "id": "junie-lite", "name": "Junie Lite (proxy)", "input": ["text", "image"] }]
    }
  }
}
```

```bash
pi --provider junie-proxy --model junie-lite "explain this repo"
```

Inside pi you normally want [`pi-junie-provider`](../pi-junie-provider) instead:
it talks ACP directly, so it needs no extra process. This proxy is for *other*
clients — open-webui, LibreChat, aider, editors, scripts, `curl`.

## Flags

| Flag | Default | Meaning |
|---|---|---|
| `-addr` | `127.0.0.1:8788` | Listen address |
| `-junie` | `junie` | Junie executable |
| `-junie-args` | — | Extra Junie CLI args, space separated |
| `-cwd` | current dir | Working directory for Junie sessions |
| `-model` | `junie-lite` | Model used when a request does not name one |
| `-models` | built-in catalog | Comma separated model ids to advertise |
| `-api-key` | `$JUNIE_OPENAI_API_KEY` | Required bearer token |
| `-timeout` | `10m` | Per-request timeout |
| `-brave-mode` | `off` | Junie `brave_mode` for the session |
| `-keep-sessions` | off | Keep Junie sessions after each request |
| `-debug` | off | Forward Junie stderr |

Junie model ids pass straight through, so `/model` selection inside the client
is Junie's own: `junie-lite`, `claude-opus-5-5`, `gpt-6.2-sol`, … Unknown ids
fail with Junie's own error (`Unsupported Junie model '…'`). Prefixing with
`junie/` is accepted and stripped.

## Images

`image_url` parts are forwarded as ACP image blocks (newest 4 per request).
Both `data:` URLs and `http(s)` URLs work; anything else, oversized (>10 MiB) or
unreachable becomes a visible `[image unavailable: …]` text marker instead of
failing the request. Unlike `pi-junie-provider`, this proxy does **not** read
local files named in the prompt: an HTTP server that opens whatever path a
client mentions is a different trust boundary.

## Tool calling

Junie has no native tool-call channel on this surface, so `tools` are offered
through the prompt. The model is told to answer with only

```
<tool_calls>[{"name":"get_weather","arguments":{"city":"Hanoi"}}]</tool_calls>
```

and the proxy converts that into standard wire format — `message.tool_calls`
with `finish_reason: "tool_calls"`, or streamed `delta.tool_calls` deltas — and
renders earlier `role:"tool"` messages back as `[tool result: <name>]` sections.

```json
{"model":"junie-lite","messages":[{"role":"user","content":"Weather in Hanoi?"}],
 "tools":[{"type":"function","function":{"name":"get_weather",
   "description":"Get the current weather for a city",
   "parameters":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}}}]}
```

```json
{"choices":[{"index":0,"message":{"role":"assistant","content":null,
  "tool_calls":[{"id":"call_…","type":"function",
    "function":{"name":"get_weather","arguments":"{\"city\":\"Hanoi\"}"}}]},
  "finish_reason":"tool_calls"}]}
```

Details:

- `tool_choice: "none"` drops the tools; `"required"` tells the model it must
  call one. Named/object `tool_choice` is treated as `auto`.
- Up to 16 calls per turn (parallel arrays supported). Arguments are always
  normalised to a JSON object string; `null` becomes `{}`.
- The parser is tolerant: fenced blocks, a bare array, a single object and
  `{"tool_calls":[…]}` all work, and a tag split across stream chunks is
  reassembled (the last 10 bytes of the stream are held back for that).
- Function schemas are *not* validated — a wrong shape reaches the client and
  the client's own validation rejects it.
- Prompt-based calling is best-effort: a very large tool set (14+ schemas) costs
  prompt tokens, and a weak model can fumble the JSON. Junie is good at it in
  practice; if it emits prose plus a block, the prose is passed through as
  `content` alongside the calls.

## Limitations

- **Serialized.** One Junie process, one turn at a time; concurrent requests
  queue (they do not fail). Run several proxies on several ports if you need
  parallelism.
- **Tool calls are prompt-driven,** not native (see above); schemas are not
  strictly enforced and no `strict: true` mode exists.
- **Streaming granularity is Junie's.** Thinking is emitted as
  `delta.reasoning_content` when Junie sends `agent_thought_chunk`, which
  current builds rarely do.
- **Junie's own prompt is always in play**; a preamble tells it to answer as a
  chat model rather than a coding agent. It mostly complies, but it may still
  pad answers.
- **ACP is not a stability-guaranteed surface** of Junie CLI. Verified against
  Junie **26.11.3 (4171.7)**.
- `usage.total_tokens` mirrors Junie's own total (which counts cache traffic),
  so it can exceed prompt + completion.

## Build and test

```bash
go build -o junie-openai .
go test ./...                          # unit tests, no Junie needed
JUNIE_IT=1 go test -run RoundTrip -v   # real ACP roundtrip
./junie-openai -addr 127.0.0.1:8788 -debug
```
