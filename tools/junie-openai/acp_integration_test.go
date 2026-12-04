package main

import (
	"context"
	"os"
	"strings"
	"testing"
	"time"
)

// TestJunieRoundTrip drives a real Junie process. It only runs when
// JUNIE_IT=1 is set, because it needs the CLI installed and authenticated:
//
//	JUNIE_IT=1 go test -run RoundTrip -v
func TestJunieRoundTrip(t *testing.T) {
	if os.Getenv("JUNIE_IT") != "1" {
		t.Skip("set JUNIE_IT=1 to run against the real Junie CLI")
	}

	bin := os.Getenv("JUNIE_BIN")
	if bin == "" {
		bin = "junie"
	}
	model := os.Getenv("JUNIE_IT_MODEL")
	if model == "" {
		model = "junie-lite"
	}

	logf := func(format string, args ...any) { t.Logf(format, args...) }
	client := newAcpClient(bin, nil, t.TempDir(), os.Getenv("JUNIE_IT_DEBUG") == "1", logf)
	defer client.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()

	var streamed strings.Builder
	result, err := client.Prompt(ctx, PromptOptions{
		Cwd:   t.TempDir(),
		Model: model,
		Blocks: []promptBlock{{
			Type: "text",
			Text: "You are a language model. Reply with exactly one word: PONG",
		}},
		BraveMode: "off",
		OnUpdate: func(update sessionUpdate) {
			if update.SessionUpdate == "agent_message_chunk" && update.Content != nil {
				streamed.WriteString(update.Content.Text)
			}
		},
	})
	if err != nil {
		t.Fatalf("prompt: %v", err)
	}
	if !strings.Contains(strings.ToUpper(streamed.String()), "PONG") {
		t.Fatalf("unexpected reply %q (stop=%s)", streamed.String(), result.StopReason)
	}
	if result.Usage.InputTokens == 0 {
		t.Errorf("no usage reported: %+v", result.Usage)
	}
	t.Logf("usage=%+v cost=%+v stop=%s", result.Usage, result.Cost, result.StopReason)
}
