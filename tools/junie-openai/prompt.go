package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// maxImages is how many images from the conversation are forwarded, newest first.
const maxImages = 4

const maxImageBytes = 10 << 20

const preamble = "You are the language model behind an OpenAI-compatible chat API. " +
	"The caller owns the tools and the repository; you only produce the assistant reply. " +
	"You cannot read files, run commands, or edit anything, and you should not try. " +
	"Answer the final message of the transcript below. " +
	"Do not add 'Changes', 'Verification' or other report sections; reply as a chat model would."

const preambleWithTools = "You are the language model behind an OpenAI-compatible chat API. " +
	"The caller owns the repository and executes the functions you request; you cannot read files or run commands yourself. " +
	"When you need an action, request a tool call and the caller returns its output in a `[tool result: ...]` section. " +
	"Answer the final message of the transcript below as the assistant turn, not as a coding agent."

type chatMessage struct {
	Role       string          `json:"role"`
	Content    json.RawMessage `json:"content"`
	Name       string          `json:"name"`
	ToolCallID string          `json:"tool_call_id"`
	ToolCalls  []chatToolCall  `json:"tool_calls"`
}

type chatToolCall struct {
	ID       string `json:"id"`
	Type     string `json:"type"`
	Function struct {
		Name      string `json:"name"`
		Arguments string `json:"arguments"`
	} `json:"function"`
}

type chatContentPart struct {
	Type     string `json:"type"`
	Text     string `json:"text"`
	ImageURL *struct {
		URL string `json:"url"`
	} `json:"image_url"`
}

// parsedContent is one message's content, split into text and images.
type parsedContent struct {
	text   string
	images []promptBlock
}

func parseContent(raw json.RawMessage) (parsedContent, error) {
	var out parsedContent
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || string(trimmed) == "null" {
		return out, nil
	}
	if trimmed[0] == '"' {
		if err := json.Unmarshal(trimmed, &out.text); err != nil {
			return out, err
		}
		return out, nil
	}
	if trimmed[0] != '[' {
		return out, fmt.Errorf("message content must be a string or an array of parts")
	}

	var parts []chatContentPart
	if err := json.Unmarshal(trimmed, &parts); err != nil {
		return out, fmt.Errorf("message content must be a string or an array of parts: %w", err)
	}
	texts := make([]string, 0, len(parts))
	for _, part := range parts {
		switch part.Type {
		case "text", "input_text":
			texts = append(texts, part.Text)
		case "image_url", "input_image":
			if part.ImageURL == nil || part.ImageURL.URL == "" {
				texts = append(texts, "[image omitted: unsupported image part]")
				continue
			}
			block, err := loadImage(part.ImageURL.URL)
			if err != nil {
				texts = append(texts, "[image unavailable: "+err.Error()+"]")
				continue
			}
			out.images = append(out.images, block)
			texts = append(texts, fmt.Sprintf("[image %s, attached below]", block.MimeType))
		default:
			texts = append(texts, fmt.Sprintf("[unsupported content part: %s]", part.Type))
		}
	}
	out.text = strings.Join(texts, "\n")
	return out, nil
}

var imageClient = &http.Client{Timeout: 15 * time.Second}

func loadImage(url string) (promptBlock, error) {
	if strings.HasPrefix(url, "data:") {
		return decodeDataURL(url)
	}
	if !strings.HasPrefix(url, "http://") && !strings.HasPrefix(url, "https://") {
		return promptBlock{}, fmt.Errorf("unsupported image url scheme")
	}
	resp, err := imageClient.Get(url)
	if err != nil {
		return promptBlock{}, fmt.Errorf("fetch failed: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return promptBlock{}, fmt.Errorf("fetch failed: HTTP %d", resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxImageBytes+1))
	if err != nil {
		return promptBlock{}, fmt.Errorf("fetch failed: %w", err)
	}
	if len(data) > maxImageBytes {
		return promptBlock{}, fmt.Errorf("image larger than %d bytes", maxImageBytes)
	}
	mime := resp.Header.Get("Content-Type")
	if i := strings.IndexByte(mime, ';'); i >= 0 {
		mime = mime[:i]
	}
	if !strings.HasPrefix(mime, "image/") {
		mime = guessMimeType(url)
	}
	return promptBlock{
		Type:     "image",
		Data:     base64.StdEncoding.EncodeToString(data),
		MimeType: mime,
	}, nil
}

func decodeDataURL(url string) (promptBlock, error) {
	comma := strings.IndexByte(url, ',')
	if comma < 0 {
		return promptBlock{}, fmt.Errorf("malformed data URL")
	}
	header := url[len("data:"):comma]
	payload := url[comma+1:]
	meta := strings.Split(header, ";")
	mime := "image/png"
	if len(meta) > 0 && strings.Contains(meta[0], "/") {
		mime = meta[0]
	}
	if !hasToken(meta, "base64") {
		return promptBlock{}, fmt.Errorf("data URL is not base64 encoded")
	}
	decoded, err := base64.StdEncoding.DecodeString(payload)
	if err != nil {
		return promptBlock{}, fmt.Errorf("invalid base64 payload")
	}
	if len(decoded) > maxImageBytes {
		return promptBlock{}, fmt.Errorf("image larger than %d bytes", maxImageBytes)
	}
	return promptBlock{Type: "image", Data: payload, MimeType: mime}, nil
}

func hasToken(meta []string, want string) bool {
	for _, item := range meta[1:] {
		if strings.EqualFold(strings.TrimSpace(item), want) {
			return true
		}
	}
	return false
}

func guessMimeType(name string) string {
	lower := strings.ToLower(name)
	switch {
	case strings.Contains(lower, ".png"):
		return "image/png"
	case strings.Contains(lower, ".jpg"), strings.Contains(lower, ".jpeg"):
		return "image/jpeg"
	case strings.Contains(lower, ".gif"):
		return "image/gif"
	case strings.Contains(lower, ".webp"):
		return "image/webp"
	case strings.Contains(lower, ".bmp"):
		return "image/bmp"
	default:
		return "image/png"
	}
}

// buildPrompt flattens an OpenAI message array into one ACP prompt, because
// `session/prompt` takes a single task description rather than a message list.
func buildPrompt(messages []chatMessage, tools []toolDef, requireTool bool) (text string, images []promptBlock, err error) {
	sections := make([]string, 0, len(messages))
	system := make([]string, 0, 2)

	for _, message := range messages {
		content, parseErr := parseContent(message.Content)
		if parseErr != nil {
			return "", nil, fmt.Errorf("messages[%s]: %w", message.Role, parseErr)
		}

		switch message.Role {
		case "system", "developer":
			if strings.TrimSpace(content.text) != "" {
				system = append(system, strings.TrimSpace(content.text))
			}
		case "user":
			sections = append(sections, "[user]\n"+content.text)
		case "tool", "function":
			name := message.Name
			if name == "" {
				name = message.ToolCallID
			}
			sections = append(sections, fmt.Sprintf("[tool result: %s]\n%s", name, content.text))
		case "assistant":
			rendered := renderAssistant(message, content.text)
			if rendered != "" {
				sections = append(sections, "[assistant]\n"+rendered)
			}
		default:
			sections = append(sections, fmt.Sprintf("[%s]\n%s", message.Role, content.text))
		}
		images = append(images, content.images...)
	}

	if len(images) > maxImages {
		images = images[len(images)-maxImages:]
	}

	parts := []string{preamble, ""}
	if len(tools) > 0 {
		parts[0] = preambleWithTools
	}
	if len(system) > 0 {
		parts = append(parts, "[system]\n"+strings.Join(system, "\n\n"))
	}
	parts = append(parts, sections...)
	if len(images) > 0 {
		parts = append(parts, fmt.Sprintf(
			"[%d image(s) attached to this prompt in transcript order; the last one is the most recent. "+
				"Use them to answer, they are not placeholders.]", len(images)))
	}
	if section := toolInstructions(tools, requireTool); section != "" {
		parts = append(parts, section)
	}

	return strings.Join(parts, "\n\n"), images, nil
}

func renderAssistant(message chatMessage, text string) string {
	parts := make([]string, 0, 1+len(message.ToolCalls))
	if strings.TrimSpace(text) != "" {
		parts = append(parts, text)
	}
	for _, call := range message.ToolCalls {
		parts = append(parts, fmt.Sprintf("[tool call %s] %s", call.Function.Name, call.Function.Arguments))
	}
	return strings.Join(parts, "\n")
}
