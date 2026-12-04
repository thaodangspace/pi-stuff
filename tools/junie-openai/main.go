// Command junie-openai serves the Junie CLI behind an OpenAI-compatible HTTP API.
//
//	POST /v1/chat/completions   streaming and non-streaming
//	GET  /v1/models            advertised Junie model ids
//	GET  /healthz              liveness + whether Junie is running
//
// Junie is not a chat endpoint: it speaks the Agent Client Protocol over stdio.
// This proxy turns a chat-completions request into one ACP turn (one Junie
// session, one prompt) and maps Junie's streamed chunks back to OpenAI deltas.
package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"
)

func main() {
	var (
		addr        = flag.String("addr", "127.0.0.1:8788", "listen address")
		junieBin    = flag.String("junie", "junie", "junie executable")
		extraArgs   = flag.String("junie-args", "", "extra junie CLI args, space separated")
		workDir     = flag.String("cwd", "", "working directory for Junie sessions (default: current directory)")
		model       = flag.String("model", "junie-lite", "model used when the request does not name one")
		modelsSpec  = flag.String("models", "", "comma separated model ids to advertise (default: built-in catalog)")
		apiKey      = flag.String("api-key", os.Getenv("JUNIE_OPENAI_API_KEY"), "require this bearer token (default: $JUNIE_OPENAI_API_KEY)")
		timeout     = flag.Duration("timeout", 10*time.Minute, "per-request timeout")
		keepSession = flag.Bool("keep-sessions", false, "keep Junie sessions instead of deleting them")
		braveMode   = flag.String("brave-mode", "off", "Junie brave_mode for the session (off, auto, on)")
		debug       = flag.Bool("debug", false, "forward Junie stderr")
	)
	flag.Parse()

	if *workDir == "" {
		if cwd, err := os.Getwd(); err == nil {
			*workDir = cwd
		}
	}

	logger := log.New(os.Stderr, "junie-openai ", log.LstdFlags|log.Lmsgprefix)
	client := newAcpClient(*junieBin, splitArgs(*extraArgs), *workDir, *debug, logger.Printf)

	srv := &server{
		client:       client,
		cwd:          *workDir,
		defaultModel: *model,
		models:       resolveModels(*modelsSpec),
		apiKey:       strings.TrimSpace(*apiKey),
		timeout:      *timeout,
		keepSessions: *keepSession,
		braveMode:    *braveMode,
		log:          logger,
		sem:          make(chan struct{}, 1),
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/v1/chat/completions", srv.withAuth(srv.handleChatCompletions))
	mux.HandleFunc("/v1/models", srv.withAuth(srv.handleModels))
	mux.HandleFunc("/v1/models/", srv.withAuth(srv.handleModel))
	mux.HandleFunc("/healthz", srv.handleHealth)
	mux.HandleFunc("/", srv.handleRoot)

	httpServer := &http.Server{
		Addr:              *addr,
		Handler:           mux,
		ReadHeaderTimeout: 15 * time.Second,
	}

	go func() {
		logger.Printf("listening on http://%s (junie=%s, models=%d, auth=%v)",
			*addr, *junieBin, len(srv.models), srv.apiKey != "")
		if err := httpServer.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logger.Fatalf("server error: %v", err)
		}
	}()

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM)
	<-stop

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = httpServer.Shutdown(ctx)
	client.Close()
	logger.Printf("stopped")
}

func splitArgs(spec string) []string {
	fields := strings.Fields(spec)
	if len(fields) == 0 {
		return nil
	}
	return fields
}

type server struct {
	client       *acpClient
	cwd          string
	defaultModel string
	models       []modelInfo
	apiKey       string
	timeout      time.Duration
	keepSessions bool
	braveMode    string
	log          *log.Logger
	sem          chan struct{}
}

// acquire serializes turns: one Junie process handles one prompt at a time.
func (s *server) acquire(ctx context.Context) error {
	select {
	case s.sem <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (s *server) release() { <-s.sem }

func (s *server) withAuth(next http.HandlerFunc) http.HandlerFunc {
	if s.apiKey == "" {
		return next
	}
	return func(w http.ResponseWriter, r *http.Request) {
		token := strings.TrimSpace(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "))
		if token == "" {
			token = strings.TrimSpace(r.Header.Get("X-API-Key"))
		}
		if token != s.apiKey {
			writeError(w, http.StatusUnauthorized, "invalid api key")
			return
		}
		next(w, r)
	}
}

func (s *server) handleHealth(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"status": "ok",
		"junie":  s.client.isRunning(),
		"cwd":    s.cwd,
		"models": len(s.models),
	})
}

func (s *server) handleRoot(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/" {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"name":    "junie-openai",
		"version": "0.1.0",
		"endpoints": []string{
			"POST /v1/chat/completions",
			"GET /v1/models",
			"GET /healthz",
		},
	})
}

type modelObject struct {
	ID            string `json:"id"`
	Object        string `json:"object"`
	Created       int64  `json:"created"`
	OwnedBy       string `json:"owned_by"`
	Name          string `json:"name,omitempty"`
	ContextWindow int    `json:"context_window,omitempty"`
	MaxTokens     int    `json:"max_output_tokens,omitempty"`
}

func (s *server) modelObjects() []modelObject {
	now := time.Now().Unix()
	out := make([]modelObject, 0, len(s.models))
	for _, item := range s.models {
		out = append(out, modelObject{
			ID:            item.ID,
			Object:        "model",
			Created:       now,
			OwnedBy:       "junie",
			Name:          item.Name,
			ContextWindow: item.ContextWindow,
			MaxTokens:     item.MaxTokens,
		})
	}
	return out
}

func (s *server) handleModels(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "use GET")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"object": "list",
		"data":   s.modelObjects(),
	})
}

func (s *server) handleModel(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimPrefix(r.URL.Path, "/v1/models/")
	for _, item := range s.modelObjects() {
		if item.ID == id {
			writeJSON(w, http.StatusOK, item)
			return
		}
	}
	writeError(w, http.StatusNotFound, "unknown model: "+id)
}

type chatRequest struct {
	Model         string        `json:"model"`
	Messages      []chatMessage `json:"messages"`
	Stream        bool          `json:"stream"`
	StreamOptions *struct {
		IncludeUsage bool `json:"include_usage"`
	} `json:"stream_options"`
	MaxTokens   int               `json:"max_tokens"`
	Temperature *float64          `json:"temperature"`
	Tools       []json.RawMessage `json:"tools"`
	ToolChoice  json.RawMessage   `json:"tool_choice"`
}

type usage struct {
	PromptTokens        int `json:"prompt_tokens"`
	CompletionTokens    int `json:"completion_tokens"`
	TotalTokens         int `json:"total_tokens"`
	PromptTokensDetails *struct {
		CachedTokens int `json:"cached_tokens"`
	} `json:"prompt_tokens_details,omitempty"`
}

type chunkDelta struct {
	Role             string          `json:"role,omitempty"`
	Content          string          `json:"content,omitempty"`
	ReasoningContent string          `json:"reasoning_content,omitempty"`
	ToolCalls        []toolCallDelta `json:"tool_calls,omitempty"`
}

type toolCallDelta struct {
	Index    int    `json:"index"`
	ID       string `json:"id,omitempty"`
	Type     string `json:"type,omitempty"`
	Function struct {
		Name      string `json:"name,omitempty"`
		Arguments string `json:"arguments,omitempty"`
	} `json:"function"`
}

type chunkChoice struct {
	Index        int        `json:"index"`
	Delta        chunkDelta `json:"delta"`
	FinishReason *string    `json:"finish_reason"`
}

type chunkResponse struct {
	ID        string        `json:"id"`
	Object    string        `json:"object"`
	Created   int64         `json:"created"`
	Model     string        `json:"model"`
	Choices   []chunkChoice `json:"choices"`
	Usage     *usage        `json:"usage,omitempty"`
	JunieCost *junieCost    `json:"junie_cost,omitempty"`
}

type completionMessage struct {
	Role      string           `json:"role"`
	Content   *string          `json:"content"`
	ToolCalls []toolCallObject `json:"tool_calls,omitempty"`
}

type toolCallObject struct {
	ID       string           `json:"id"`
	Type     string           `json:"type"`
	Function toolCallFunction `json:"function"`
}

type toolCallFunction struct {
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

type completionChoice struct {
	Index        int               `json:"index"`
	Message      completionMessage `json:"message"`
	FinishReason string            `json:"finish_reason"`
}

type chatResponse struct {
	ID        string             `json:"id"`
	Object    string             `json:"object"`
	Created   int64              `json:"created"`
	Model     string             `json:"model"`
	Choices   []completionChoice `json:"choices"`
	Usage     usage              `json:"usage"`
	JunieCost *junieCost         `json:"junie_cost,omitempty"`
}

func (s *server) handleChatCompletions(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "use POST")
		return
	}

	var req chatRequest
	decoder := json.NewDecoder(io.LimitReader(r.Body, 64<<20))
	if err := decoder.Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body: "+err.Error())
		return
	}
	if len(req.Messages) == 0 {
		writeError(w, http.StatusBadRequest, "messages must not be empty")
		return
	}

	model := strings.TrimPrefix(strings.TrimSpace(req.Model), "junie/")
	if model == "" || model == "default" {
		model = s.defaultModel
	}

	tools := parseToolDefs(req.Tools)
	if toolChoiceNone(req.ToolChoice) {
		tools = nil
	}
	requireTool := toolChoiceIs(req.ToolChoice, "required")
	if len(tools) > 0 {
		s.log.Printf("%s: %d tool(s) offered through the prompt shim (required=%v)", model, len(tools), requireTool)
	}

	promptText, images, err := buildPrompt(req.Messages, tools, requireTool)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	blocks := make([]promptBlock, 0, 1+len(images))
	blocks = append(blocks, promptBlock{Type: "text", Text: promptText})
	blocks = append(blocks, images...)

	ctx, cancel := context.WithTimeout(r.Context(), s.timeout)
	defer cancel()

	started := time.Now()
	if err := s.acquire(ctx); err != nil {
		writeError(w, http.StatusServiceUnavailable, "server is shutting down")
		return
	}
	defer s.release()

	if req.Stream {
		s.streamTurn(ctx, w, model, blocks, promptText, len(images), started)
		return
	}
	s.blockingTurn(ctx, w, model, blocks, promptText, len(images), started)
}

func toolChoiceIs(raw json.RawMessage, want string) bool {
	return strings.EqualFold(strings.TrimSpace(strings.Trim(string(raw), `"`)), want)
}

func toolChoiceNone(raw json.RawMessage) bool { return toolChoiceIs(raw, "none") }

func promptOptions(s *server, model string, blocks []promptBlock) PromptOptions {
	return PromptOptions{
		Cwd:         s.cwd,
		Model:       model,
		Blocks:      blocks,
		BraveMode:   s.braveMode,
		KeepSession: s.keepSessions,
	}
}

func (s *server) blockingTurn(ctx context.Context, w http.ResponseWriter, model string, blocks []promptBlock, promptText string, imageCount int, started time.Time) {
	var raw strings.Builder
	opts := promptOptions(s, model, blocks)
	opts.OnUpdate = func(update sessionUpdate) {
		if update.SessionUpdate == "agent_message_chunk" && update.Content != nil && update.Content.Type == "text" {
			raw.WriteString(update.Content.Text)
		}
	}

	result, err := s.client.Prompt(ctx, opts)
	if err != nil {
		s.logTurn(model, promptText, imageCount, started, result, nil, err)
		status := http.StatusBadGateway
		if errors.Is(err, context.DeadlineExceeded) {
			status = http.StatusGatewayTimeout
		}
		writeError(w, status, err.Error())
		return
	}

	extractor := &toolExtractor{}
	text, _ := extractor.push(raw.String())
	tail, _ := extractor.finish()
	text += tail
	calls := extractor.all()
	s.logTurn(model, promptText, imageCount, started, result, calls, nil)

	message := completionMessage{Role: "assistant"}
	if text != "" || len(calls) == 0 {
		message.Content = &text
	}
	message.ToolCalls = toToolCallObjects(calls)

	body := chatResponse{
		ID:      "chatcmpl-" + randomID(),
		Object:  "chat.completion",
		Created: started.Unix(),
		Model:   model,
		Choices: []completionChoice{{
			Index:        0,
			Message:      message,
			FinishReason: finishReasonFor(result.StopReason, calls),
		}},
		Usage:     toUsage(result),
		JunieCost: result.Cost,
	}
	writeJSON(w, http.StatusOK, body)
}

func toToolCallObjects(calls []toolCall) []toolCallObject {
	if len(calls) == 0 {
		return nil
	}
	out := make([]toolCallObject, 0, len(calls))
	for _, call := range calls {
		out = append(out, toolCallObject{
			ID:   toolCallID(),
			Type: "function",
			Function: toolCallFunction{
				Name:      call.Name,
				Arguments: renderArguments(call),
			},
		})
	}
	return out
}

func finishReasonFor(stopReason string, calls []toolCall) string {
	if len(calls) > 0 {
		return "tool_calls"
	}
	return finishReason(stopReason)
}

func (s *server) streamTurn(ctx context.Context, w http.ResponseWriter, model string, blocks []promptBlock, promptText string, imageCount int, started time.Time) {
	flusher, _ := w.(http.Flusher)
	header := w.Header()
	header.Set("Content-Type", "text/event-stream; charset=utf-8")
	header.Set("Cache-Control", "no-cache")
	header.Set("Connection", "keep-alive")
	header.Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)

	sse := &sseWriter{w: w, flusher: flusher}
	id := "chatcmpl-" + randomID()
	created := started.Unix()

	sse.send(chunkResponse{
		ID: id, Object: "chat.completion.chunk", Created: created, Model: model,
		Choices: []chunkChoice{{Index: 0, Delta: chunkDelta{Role: "assistant"}}},
	})

	var raw strings.Builder
	extractor := &toolExtractor{}
	var calls []toolCall
	opts := promptOptions(s, model, blocks)
	opts.OnUpdate = func(update sessionUpdate) {
		if update.Content == nil || update.Content.Type != "text" {
			return
		}
		switch update.SessionUpdate {
		case "agent_message_chunk":
			raw.WriteString(update.Content.Text)
			text, found := extractor.push(update.Content.Text)
			if text != "" {
				sse.send(chunkResponse{
					ID: id, Object: "chat.completion.chunk", Created: created, Model: model,
					Choices: []chunkChoice{{Index: 0, Delta: chunkDelta{Content: text}}},
				})
			}
			if len(found) > 0 {
				calls = append(calls, found...)
				sse.sendToolCalls(id, created, model, len(found), found, len(calls)-len(found))
			}
		case "agent_thought_chunk":
			sse.send(chunkResponse{
				ID: id, Object: "chat.completion.chunk", Created: created, Model: model,
				Choices: []chunkChoice{{Index: 0, Delta: chunkDelta{ReasoningContent: update.Content.Text}}},
			})
		}
	}

	result, err := s.client.Prompt(ctx, opts)
	if err == nil {
		if tail, found := extractor.finish(); tail != "" || len(found) > 0 {
			if tail != "" {
				sse.send(chunkResponse{
					ID: id, Object: "chat.completion.chunk", Created: created, Model: model,
					Choices: []chunkChoice{{Index: 0, Delta: chunkDelta{Content: tail}}},
				})
			}
			if len(found) > 0 {
				sse.sendToolCalls(id, created, model, len(found), found, len(calls))
				calls = append(calls, found...)
			}
		}
	}
	s.logTurn(model, promptText, imageCount, started, result, calls, err)
	if err != nil {
		sse.send(apiErrorBody(err.Error(), "junie_error"))
		sse.raw("data: [DONE]\n\n")
		return
	}

	finish := finishReasonFor(result.StopReason, calls)
	sse.send(chunkResponse{
		ID: id, Object: "chat.completion.chunk", Created: created, Model: model,
		Choices: []chunkChoice{{Index: 0, FinishReason: &finish}},
	})
	u := toUsage(result)
	sse.send(chunkResponse{
		ID: id, Object: "chat.completion.chunk", Created: created, Model: model,
		Choices: []chunkChoice{}, Usage: &u, JunieCost: result.Cost,
	})
	sse.raw("data: [DONE]\n\n")
}

// sendToolCalls emits one chunk carrying the given calls, starting at `first`.
func (s *sseWriter) sendToolCalls(id string, created int64, model string, count int, calls []toolCall, first int) {
	deltas := make([]toolCallDelta, 0, count)
	for i, call := range calls {
		delta := toolCallDelta{Index: first + i, ID: toolCallID(), Type: "function"}
		delta.Function.Name = call.Name
		delta.Function.Arguments = renderArguments(call)
		deltas = append(deltas, delta)
	}
	s.send(chunkResponse{
		ID: id, Object: "chat.completion.chunk", Created: created, Model: model,
		Choices: []chunkChoice{{Index: 0, Delta: chunkDelta{ToolCalls: deltas}}},
	})
}

func (s *server) logTurn(model, promptText string, imageCount int, started time.Time, result promptResult, calls []toolCall, err error) {
	elapsed := time.Since(started).Round(time.Millisecond)
	if err != nil {
		s.log.Printf("%s: failed after %s: %v", model, elapsed, err)
		return
	}
	callsSummary := ""
	if len(calls) > 0 {
		callsSummary = ", " + describeCalls(calls)
	}
	cost := 0.0
	currency := "USD"
	if result.Cost != nil {
		cost = result.Cost.Amount
		currency = result.Cost.Currency
	}
	s.log.Printf("%s: ok in %s, prompt %dB/%d img, in=%d out=%d cached=%d, cost=%g %s, stop=%s%s",
		model, elapsed, len(promptText), imageCount,
		result.Usage.InputTokens, result.Usage.OutputTokens, result.Usage.CachedReadTokens,
		cost, currency, result.StopReason, callsSummary)
}

func toUsage(result promptResult) usage {
	total := result.Usage.TotalTokens
	if total < result.Usage.InputTokens+result.Usage.OutputTokens {
		total = result.Usage.InputTokens + result.Usage.OutputTokens
	}
	u := usage{
		PromptTokens:     result.Usage.InputTokens,
		CompletionTokens: result.Usage.OutputTokens,
		TotalTokens:      total,
	}
	if result.Usage.CachedReadTokens > 0 {
		u.PromptTokensDetails = &struct {
			CachedTokens int `json:"cached_tokens"`
		}{CachedTokens: result.Usage.CachedReadTokens}
	}
	return u
}

func finishReason(stopReason string) string {
	switch stopReason {
	case "max_tokens", "max_turn_requests", "length":
		return "length"
	case "refusal":
		return "content_filter"
	default:
		return "stop"
	}
}

type sseWriter struct {
	mu      sync.Mutex
	w       http.ResponseWriter
	flusher http.Flusher
}

func (s *sseWriter) raw(chunk string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, _ = io.WriteString(s.w, chunk)
	if s.flusher != nil {
		s.flusher.Flush()
	}
}

func (s *sseWriter) send(payload any) {
	data, err := json.Marshal(payload)
	if err != nil {
		return
	}
	s.raw(fmt.Sprintf("data: %s\n\n", data))
}

type apiErrorPayload struct {
	Error struct {
		Message string `json:"message"`
		Type    string `json:"type"`
		Code    string `json:"code,omitempty"`
	} `json:"error"`
}

func apiErrorBody(message, kind string) apiErrorPayload {
	var body apiErrorPayload
	body.Error.Message = message
	body.Error.Type = kind
	return body
}

func writeError(w http.ResponseWriter, status int, message string) {
	body := apiErrorBody(message, "invalid_request_error")
	if status >= 500 {
		body.Error.Type = "api_error"
	}
	writeJSON(w, status, body)
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	data, err := json.Marshal(payload)
	if err != nil {
		http.Error(w, `{"error":{"message":"encoding failed","type":"api_error"}}`, http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(append(data, '\n'))
}

func randomID() string {
	buf := make([]byte, 12)
	if _, err := rand.Read(buf); err != nil {
		return fmt.Sprintf("%d", time.Now().UnixNano())
	}
	return hex.EncodeToString(buf)
}
