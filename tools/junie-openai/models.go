package main

import "strings"

// modelInfo is the slice of a Junie model the OpenAI-compatible surface needs.
type modelInfo struct {
	ID            string
	Name          string
	ContextWindow int
	MaxTokens     int
}

func m(id, name string, contextWindow, maxTokens int) modelInfo {
	if contextWindow == 0 {
		contextWindow = 200_000
	}
	if maxTokens == 0 {
		maxTokens = 32_000
	}
	return modelInfo{ID: id, Name: name, ContextWindow: contextWindow, MaxTokens: maxTokens}
}

// defaultModels mirrors pi-junie-provider/src/models.ts. Junie resolves each id
// to its real backend, so this list only needs to be a reasonable default.
var defaultModels = []modelInfo{
	m("junie-lite", "Junie Lite", 1_000_000, 32_000),
	m("claude-haiku-5-5", "Claude Haiku 5.5", 0, 0),
	m("gemini-3.8-flash", "Gemini 3.8 Flash", 1_000_000, 0),
	m("claude-sonnet-5-5", "Claude Sonnet 5.5", 1_000_000, 0),
	m("claude-fable-5-2", "Claude Fable 5.2", 1_000_000, 0),
	m("claude-opus-5-5", "Claude Opus 5.5", 1_000_000, 64_000),
	m("gpt-6.1-terra", "GPT-6.1 Terra", 0, 0),
	m("gpt-6.2-sol", "GPT-6.2 Sol", 0, 0),
	m("gpt-6.2-astra", "GPT-6.2 Astra", 0, 0),
	m("gemini-4-neon", "Gemini 4 Neon", 1_000_000, 0),
	m("grok-4.7", "Grok 4.7", 0, 0),
}

// resolveModels applies the -models override (comma separated ids).
func resolveModels(spec string) []modelInfo {
	spec = strings.TrimSpace(spec)
	if spec == "" {
		return defaultModels
	}
	out := make([]modelInfo, 0, 4)
	for _, raw := range strings.Split(spec, ",") {
		id := strings.TrimSpace(raw)
		if id == "" {
			continue
		}
		found := false
		for _, known := range defaultModels {
			if known.ID == id {
				out = append(out, known)
				found = true
				break
			}
		}
		if !found {
			out = append(out, m(id, titleize(id), 0, 0))
		}
	}
	if len(out) == 0 {
		return defaultModels
	}
	return out
}

func titleize(id string) string {
	fields := strings.FieldsFunc(id, func(r rune) bool { return r == '-' || r == '_' || r == '.' })
	for i, field := range fields {
		if field == "" {
			continue
		}
		if field == strings.ToUpper(field) {
			continue
		}
		fields[i] = strings.ToUpper(field[:1]) + field[1:]
	}
	return strings.Join(fields, " ")
}
