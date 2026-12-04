// Prompt-based function calling.
//
// Junie has no native tool-call channel on the ACP surface we use: it streams
// text and nothing else. So the OpenAI `tools` array is rendered into the
// prompt as a strict protocol — the model answers with
//
//	<tool_calls>[{"name":"read","arguments":{"path":"x"}}]</tool_calls>
//
// and this file turns that into real OpenAI `tool_calls` (streaming deltas or a
// message field), with `finish_reason: "tool_calls"`.
package main

import (
	"encoding/json"
	"fmt"
	"strings"
)

const (
	toolOpenTag  = "<tool_calls>"
	toolCloseTag = "</tool_calls>"
	// maxToolCalls caps one turn so a runaway reply cannot flood the client.
	maxToolCalls = 16
)

type toolDef struct {
	Name        string
	Description string
	Parameters  json.RawMessage
}

type toolCall struct {
	Name      string
	Arguments string // JSON object, as OpenAI encodes it
}

func parseToolDefs(raw []json.RawMessage) []toolDef {
	out := make([]toolDef, 0, len(raw))
	for _, entry := range raw {
		var wrapper struct {
			Type     string `json:"type"`
			Function *struct {
				Name        string          `json:"name"`
				Description string          `json:"description"`
				Parameters  json.RawMessage `json:"parameters"`
			} `json:"function"`
			// Tolerate flat definitions too.
			Name        string          `json:"name"`
			Description string          `json:"description"`
			Parameters  json.RawMessage `json:"parameters"`
		}
		if err := json.Unmarshal(entry, &wrapper); err != nil {
			continue
		}
		def := toolDef{Name: wrapper.Name, Description: wrapper.Description, Parameters: wrapper.Parameters}
		if wrapper.Function != nil {
			def = toolDef{
				Name:        wrapper.Function.Name,
				Description: wrapper.Function.Description,
				Parameters:  wrapper.Function.Parameters,
			}
		}
		def.Name = strings.TrimSpace(def.Name)
		if def.Name == "" {
			continue
		}
		out = append(out, def)
	}
	return out
}

// toolInstructions is appended to the prompt when the request carries tools.
func toolInstructions(tools []toolDef, requireTool bool) string {
	if len(tools) == 0 {
		return ""
	}

	var b strings.Builder
	b.WriteString("[tools]\n")
	b.WriteString("The caller executes these functions; you cannot run them yourself.\n")
	b.WriteString(`To call one or more, reply with ONLY this block and no other text:` + "\n")
	b.WriteString(`<tool_calls>[{"name":"<function>","arguments":{...}}]</tool_calls>` + "\n")
	b.WriteString("Rules: `arguments` is a JSON object matching the function's parameters; you may include several calls in the array; ")
	b.WriteString("no prose, no markdown fences, no explanation outside the block. ")
	b.WriteString("A result comes back as a `[tool result: <function>]` section — use it and continue. ")
	b.WriteString("If no call is needed, reply with normal text and no block.")
	if requireTool {
		b.WriteString(" This turn you must call at least one function.")
	}
	b.WriteString("\nFunctions:\n")
	for _, def := range tools {
		b.WriteString("- " + def.Name)
		if desc := strings.TrimSpace(def.Description); desc != "" {
			b.WriteString(": " + strings.ReplaceAll(desc, "\n", " "))
		}
		b.WriteString("\n")
		if params := strings.TrimSpace(string(def.Parameters)); params != "" && params != "null" {
			b.WriteString("  parameters: " + params + "\n")
		}
	}
	return b.String()
}

type rawToolCall struct {
	Name       string          `json:"name"`
	Tool       string          `json:"tool"`
	Arguments  json.RawMessage `json:"arguments"`
	Args       json.RawMessage `json:"args"`
	Parameters json.RawMessage `json:"parameters"`
	Function   *struct {
		Name      string          `json:"name"`
		Arguments json.RawMessage `json:"arguments"`
	} `json:"function"`
}

// parseToolCallBlock turns the payload of a <tool_calls> block into calls. It
// accepts a JSON array, a single object, or {"tool_calls": [...]}.
func parseToolCallBlock(block string) []toolCall {
	block = strings.TrimSpace(block)
	if block == "" {
		return nil
	}
	block = stripFence(block)

	var entries []rawToolCall
	if err := json.Unmarshal([]byte(block), &entries); err != nil {
		var single struct {
			ToolCalls []rawToolCall `json:"tool_calls"`
			rawToolCall
		}
		if err := json.Unmarshal([]byte(block), &single); err != nil {
			return nil
		}
		entries = single.ToolCalls
		if len(entries) == 0 {
			entries = []rawToolCall{single.rawToolCall}
		}
	}

	calls := make([]toolCall, 0, len(entries))
	for _, entry := range entries {
		name := firstNonEmpty(entry.Name, entry.Tool)
		args := firstRaw(entry.Arguments, entry.Args, entry.Parameters)
		if entry.Function != nil {
			if name == "" {
				name = entry.Function.Name
			}
			if len(args) == 0 {
				args = entry.Function.Arguments
			}
		}
		name = strings.TrimSpace(name)
		if name == "" {
			continue
		}
		calls = append(calls, toolCall{Name: name, Arguments: normalizeArguments(args)})
		if len(calls) >= maxToolCalls {
			break
		}
	}
	return calls
}

func stripFence(block string) string {
	if !strings.HasPrefix(block, "```") {
		return block
	}
	body := strings.TrimPrefix(block, "```")
	if idx := strings.IndexByte(body, '\n'); idx >= 0 {
		body = body[idx+1:]
	}
	if idx := strings.LastIndex(body, "```"); idx >= 0 {
		body = body[:idx]
	}
	return strings.TrimSpace(body)
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if strings.TrimSpace(value) != "" {
			return value
		}
	}
	return ""
}

func firstRaw(values ...json.RawMessage) json.RawMessage {
	for _, value := range values {
		if len(value) > 0 && string(value) != "null" {
			return value
		}
	}
	return nil
}

// normalizeArguments makes sure the arguments are a JSON object string, which
// is what the OpenAI wire format expects.
func normalizeArguments(raw json.RawMessage) string {
	if len(raw) == 0 {
		return "{}"
	}
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return "{}"
	}
	// Arguments may arrive as a JSON-encoded string containing JSON.
	if trimmed[0] == '"' {
		var inner string
		if err := json.Unmarshal([]byte(trimmed), &inner); err == nil {
			inner = strings.TrimSpace(inner)
			if inner == "" {
				return "{}"
			}
			return inner
		}
	}
	return trimmed
}

// toolExtractor splits a streamed reply into visible text and tool calls. It
// holds back just enough bytes to notice the tag split across chunks.
type toolExtractor struct {
	pending string
	block   string
	inBlock bool
	calls   []toolCall
	seen    int
}

// push consumes one text delta and returns the text that is safe to emit now
// plus any tool calls completed by this delta.
func (e *toolExtractor) push(delta string) (string, []toolCall) {
	if delta == "" {
		return "", nil
	}
	e.pending += delta
	var text strings.Builder
	var found []toolCall

	for {
		if e.inBlock {
			e.block += e.pending
			e.pending = ""
			idx := strings.Index(e.block, toolCloseTag)
			if idx < 0 {
				break
			}
			body := e.block[:idx]
			e.pending = e.block[idx+len(toolCloseTag):]
			e.block = body
			found = append(found, e.completeBlock()...)
			continue
		}

		idx := strings.Index(e.pending, toolOpenTag)
		if idx < 0 {
			// Emit everything except a possible partial tag at the tail.
			keep := len(toolOpenTag) - 1
			if len(e.pending) > keep {
				text.WriteString(e.pending[:len(e.pending)-keep])
				e.pending = e.pending[len(e.pending)-keep:]
			}
			break
		}
		text.WriteString(e.pending[:idx])
		e.pending = e.pending[idx+len(toolOpenTag):]
		e.block = ""
		e.inBlock = true
	}

	return text.String(), found
}

func (e *toolExtractor) completeBlock() []toolCall {
	calls := parseToolCallBlock(e.block)
	e.block = ""
	e.inBlock = false
	if len(calls) > 0 {
		e.calls = append(e.calls, calls...)
	}
	return calls
}

// finish flushes whatever is left when the turn ends.
func (e *toolExtractor) finish() (string, []toolCall) {
	if e.inBlock {
		// Unterminated block: salvage parsable JSON, otherwise treat it as text.
		block := e.block
		e.block = ""
		e.inBlock = false
		if calls := parseToolCallBlock(block); len(calls) > 0 {
			e.calls = append(e.calls, calls...)
			text := e.pending
			e.pending = ""
			return text, calls
		}
		e.pending = toolOpenTag + block + e.pending
	}
	text := e.pending
	e.pending = ""
	return text, nil
}

func (e *toolExtractor) all() []toolCall { return e.calls }

// toolCallID matches the shape clients expect ("call_" + random suffix).
func toolCallID() string { return "call_" + randomID() }

func renderArguments(call toolCall) string {
	if call.Arguments == "" {
		return "{}"
	}
	return call.Arguments
}

func describeCalls(calls []toolCall) string {
	names := make([]string, 0, len(calls))
	for _, call := range calls {
		names = append(names, call.Name)
	}
	return fmt.Sprintf("%d call(s): %s", len(calls), strings.Join(names, ","))
}
