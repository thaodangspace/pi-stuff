package main

import (
	"encoding/json"
	"strings"
	"testing"
)

func feed(t *testing.T, extractor *toolExtractor, chunks ...string) (text string, calls []toolCall) {
	t.Helper()
	for _, chunk := range chunks {
		out, found := extractor.push(chunk)
		text += out
		calls = append(calls, found...)
	}
	tail, final := extractor.finish()
	text += tail
	calls = append(calls, final...)
	return text, calls
}

func TestExtractorNoTools(t *testing.T) {
	extractor := &toolExtractor{}
	text, calls := feed(t, extractor, "Hello", " there", ", friend")
	if text != "Hello there, friend" {
		t.Errorf("text = %q", text)
	}
	if len(calls) != 0 {
		t.Errorf("unexpected calls: %+v", calls)
	}
}

func TestExtractorSingleCall(t *testing.T) {
	extractor := &toolExtractor{}
	text, calls := feed(t, extractor, "let me look ", `<tool_calls>[{"name":"read","arguments":{"path":"a.go"}}]</tool_calls>`)
	if strings.TrimSpace(text) != "let me look" {
		t.Errorf("text = %q", text)
	}
	if len(calls) != 1 || calls[0].Name != "read" || calls[0].Arguments != `{"path":"a.go"}` {
		t.Fatalf("calls = %+v", calls)
	}
}

func TestExtractorTagSplitAcrossChunks(t *testing.T) {
	extractor := &toolExtractor{}
	text, calls := feed(t, extractor, "hm", "<tool_", `calls>[{"name":"bash","arguments":{"command":"ls -la"}}]</tool_`, "calls>", "done")
	if strings.Contains(text, "tool_") {
		t.Errorf("tag leaked into text: %q", text)
	}
	if len(calls) != 1 || calls[0].Name != "bash" {
		t.Fatalf("calls = %+v (text=%q)", calls, text)
	}
	if !strings.Contains(text, "done") {
		t.Errorf("text after block lost: %q", text)
	}
}

func TestExtractorMultipleCallsAndBlocks(t *testing.T) {
	extractor := &toolExtractor{}
	payload := `<tool_calls>[{"name":"a","arguments":{"x":1}},{"name":"b","arguments":"{\"y\":2}"}]</tool_calls>`
	_, calls := feed(t, extractor, payload, "", `<tool_calls>{"name":"c","arguments":null}</tool_calls>`)
	if len(calls) != 3 {
		t.Fatalf("calls = %+v", calls)
	}
	if calls[0].Name != "a" || calls[1].Name != "b" || calls[2].Name != "c" {
		t.Errorf("unexpected names: %+v", calls)
	}
	if calls[1].Arguments != `{"y":2}` {
		t.Errorf("string arguments not unwrapped: %q", calls[1].Arguments)
	}
	if calls[2].Arguments != "{}" {
		t.Errorf("null arguments should become {}, got %q", calls[2].Arguments)
	}
}

func TestExtractorFencedBlock(t *testing.T) {
	extractor := &toolExtractor{}
	_, calls := feed(t, extractor, "<tool_calls>```json\n[{\"name\":\"x\",\"arguments\":{}}]\n```</tool_calls>")
	if len(calls) != 1 || calls[0].Name != "x" {
		t.Fatalf("calls = %+v", calls)
	}
}

func TestExtractorUnterminatedBlockSalvaged(t *testing.T) {
	extractor := &toolExtractor{}
	_, calls := feed(t, extractor, `<tool_calls>[{"name":"read","arguments":{"path":"a"}}]`)
	if len(calls) != 1 || calls[0].Name != "read" {
		t.Fatalf("calls = %+v", calls)
	}
}

func TestExtractorUnterminatedGarbageStaysText(t *testing.T) {
	extractor := &toolExtractor{}
	text, calls := feed(t, extractor, "answer: ", `<tool_calls>not json`)
	if len(calls) != 0 {
		t.Fatalf("unexpected calls: %+v", calls)
	}
	if !strings.Contains(text, "not json") {
		t.Errorf("garbage block dropped: %q", text)
	}
}

func TestParseToolDefs(t *testing.T) {
	raw := []json.RawMessage{
		json.RawMessage(`{"type":"function","function":{"name":"read","description":"Read a file","parameters":{"type":"object","required":["path"]}}}`),
		json.RawMessage(`{"name":"flat","description":"flat shape"}`),
		json.RawMessage(`{"type":"function","function":{"description":"no name"}}`),
	}
	defs := parseToolDefs(raw)
	if len(defs) != 2 {
		t.Fatalf("defs = %+v", defs)
	}
	if defs[0].Name != "read" || defs[0].Description != "Read a file" {
		t.Errorf("defs[0] = %+v", defs[0])
	}
	if !strings.Contains(string(defs[0].Parameters), `"required":["path"]`) {
		t.Errorf("parameters lost: %s", defs[0].Parameters)
	}
	if defs[1].Name != "flat" {
		t.Errorf("defs[1] = %+v", defs[1])
	}
}

func TestBuildPromptWithTools(t *testing.T) {
	defs := parseToolDefs([]json.RawMessage{
		json.RawMessage(`{"type":"function","function":{"name":"read","description":"Read a file","parameters":{"type":"object"}}}`),
	})
	text, _, err := buildPrompt(messages(t, `[{"role":"user","content":"open a.go"}]`), defs, true)
	if err != nil {
		t.Fatalf("buildPrompt: %v", err)
	}
	for _, want := range []string{
		"executes the functions you request",
		"[tools]",
		"<tool_calls>[{\"name\":\"<function>\",\"arguments\":{...}}]</tool_calls>",
		"- read: Read a file",
		"parameters: {\"type\":\"object\"}",
		"must call at least one function",
	} {
		if !strings.Contains(text, want) {
			t.Errorf("prompt missing %q\n---\n%s", want, text)
		}
	}
	// Without tools the coding-agent preamble is used instead.
	plain, _, _ := buildPrompt(messages(t, `[{"role":"user","content":"hi"}]`), nil, false)
	if strings.Contains(plain, "[tools]") || strings.Contains(plain, "request a tool call") {
		t.Errorf("tool section leaked into plain prompt:\n%s", plain)
	}
}
