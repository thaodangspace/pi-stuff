package main

import (
	"encoding/json"
	"strings"
	"testing"
)

func messages(t *testing.T, raw string) []chatMessage {
	t.Helper()
	var msgs []chatMessage
	if err := json.Unmarshal([]byte(raw), &msgs); err != nil {
		t.Fatalf("bad test fixture: %v", err)
	}
	return msgs
}

func TestBuildPromptSections(t *testing.T) {
	msgs := messages(t, `[
		{"role":"system","content":"be terse"},
		{"role":"user","content":"hello"},
		{"role":"assistant","content":"hi"},
		{"role":"tool","name":"read","content":"file body"},
		{"role":"user","content":"and now?"}
	]`)

	text, images, err := buildPrompt(msgs, nil, false)
	if err != nil {
		t.Fatalf("buildPrompt: %v", err)
	}
	if len(images) != 0 {
		t.Fatalf("expected no images, got %d", len(images))
	}
	for _, want := range []string{
		"You are the language model behind an OpenAI-compatible chat API",
		"[system]\nbe terse",
		"[user]\nhello",
		"[assistant]\nhi",
		"[tool result: read]\nfile body",
		"[user]\nand now?",
	} {
		if !strings.Contains(text, want) {
			t.Errorf("prompt missing %q\n---\n%s", want, text)
		}
	}
	if strings.Index(text, "[user]\nhello") > strings.Index(text, "[user]\nand now?") {
		t.Error("sections are out of order")
	}
}

func TestBuildPromptRendersToolCalls(t *testing.T) {
	msgs := messages(t, `[
		{"role":"assistant","content":null,"tool_calls":[{"id":"c1","type":"function","function":{"name":"bash","arguments":"{\"cmd\":\"ls\"}"}}]}
	]`)

	text, _, err := buildPrompt(msgs, nil, false)
	if err != nil {
		t.Fatalf("buildPrompt: %v", err)
	}
	if !strings.Contains(text, `[tool call bash] {"cmd":"ls"}`) {
		t.Fatalf("tool call not rendered:\n%s", text)
	}
}

func TestBuildPromptImages(t *testing.T) {
	const pixel = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
	var parts []string
	for i := 0; i < 6; i++ {
		parts = append(parts, `{"type":"image_url","image_url":{"url":"`+pixel+`"}}`)
	}
	raw := `[{"role":"user","content":[{"type":"text","text":"look"},` + strings.Join(parts, ",") + `]}]`

	text, images, err := buildPrompt(messages(t, raw), nil, false)
	if err != nil {
		t.Fatalf("buildPrompt: %v", err)
	}
	if len(images) != maxImages {
		t.Fatalf("expected %d images, got %d", maxImages, len(images))
	}
	if images[0].Type != "image" || images[0].MimeType != "image/png" || images[0].Data == "" {
		t.Fatalf("unexpected image block: %+v", images[0])
	}
	if !strings.Contains(text, "[image image/png, attached below]") {
		t.Errorf("placeholder missing:\n%s", text)
	}
	if !strings.Contains(text, "[4 image(s) attached") {
		t.Errorf("attachment note missing:\n%s", text)
	}
}

func TestBuildPromptBrokenImageBecomesText(t *testing.T) {
	msgs := messages(t, `[{"role":"user","content":[{"type":"text","text":"see"},{"type":"image_url","image_url":{"url":"ftp://nope/x.png"}}]}]`)

	text, images, err := buildPrompt(msgs, nil, false)
	if err != nil {
		t.Fatalf("buildPrompt: %v", err)
	}
	if len(images) != 0 {
		t.Fatalf("expected no images, got %d", len(images))
	}
	if !strings.Contains(text, "[image unavailable:") {
		t.Fatalf("missing unavailable marker:\n%s", text)
	}
}

func TestBuildPromptRejectsBadContent(t *testing.T) {
	msgs := []chatMessage{{Role: "user", Content: json.RawMessage(`42`)}}
	if _, _, err := buildPrompt(msgs, nil, false); err == nil {
		t.Fatal("expected an error for numeric content")
	}
}

func TestResolveModelsOverride(t *testing.T) {
	got := resolveModels("junie-lite,my-custom-model")
	if len(got) != 2 {
		t.Fatalf("expected 2 models, got %d", len(got))
	}
	if got[0].ID != "junie-lite" || got[0].ContextWindow != 1_000_000 {
		t.Errorf("known model lost its metadata: %+v", got[0])
	}
	if got[1].ID != "my-custom-model" || got[1].Name != "My Custom Model" {
		t.Errorf("unexpected custom model: %+v", got[1])
	}
	if got := resolveModels(""); len(got) != len(defaultModels) {
		t.Errorf("empty override should keep the default catalog")
	}
}

func TestFinishReason(t *testing.T) {
	cases := map[string]string{
		"end_turn":          "stop",
		"max_tokens":        "length",
		"max_turn_requests": "length",
		"refusal":           "content_filter",
		"cancelled":         "stop",
		"":                  "stop",
	}
	for in, want := range cases {
		if got := finishReason(in); got != want {
			t.Errorf("finishReason(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestToUsagePrefersLargerTotal(t *testing.T) {
	got := toUsage(promptResult{Usage: promptUsage{InputTokens: 100, OutputTokens: 20, TotalTokens: 400, CachedReadTokens: 50}})
	if got.TotalTokens != 400 {
		t.Errorf("total = %d, want 400", got.TotalTokens)
	}
	if got.PromptTokensDetails == nil || got.PromptTokensDetails.CachedTokens != 50 {
		t.Errorf("cached tokens not reported: %+v", got.PromptTokensDetails)
	}

	got = toUsage(promptResult{Usage: promptUsage{InputTokens: 100, OutputTokens: 20}})
	if got.TotalTokens != 120 {
		t.Errorf("total = %d, want 120", got.TotalTokens)
	}
	if got.PromptTokensDetails != nil {
		t.Errorf("unexpected cached details: %+v", got.PromptTokensDetails)
	}
}
