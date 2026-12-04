// Agent Client Protocol (ACP) client for the Junie CLI.
//
// `junie --acp=true` speaks JSON-RPC 2.0 over stdio: newline-delimited JSON, one
// message per line. We drive exactly what a chat completion needs:
//
//	initialize -> session/new -> session/set_model -> session/prompt
//
// and nothing that turns Junie into an agent on our machine: the client
// advertises empty clientCapabilities and the child runs with
// `--allowed-tools=`, so Junie's own file/shell tools are gone.
//
// Verified against Junie 26.11.3 (4171.7).
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	rpcTimeout     = 15 * time.Minute
	cancelGrace    = 2 * time.Second
	stderrTailSize = 40
)

type promptBlock struct {
	Type     string `json:"type"`
	Text     string `json:"text,omitempty"`
	Data     string `json:"data,omitempty"`
	MimeType string `json:"mimeType,omitempty"`
}

type sessionUpdate struct {
	SessionUpdate string         `json:"sessionUpdate"`
	Content       *updateContent `json:"content"`
	Cost          *junieCost     `json:"cost"`
}

type updateContent struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

type junieCost struct {
	Amount   float64 `json:"amount"`
	Currency string  `json:"currency"`
}

type promptUsage struct {
	InputTokens       int `json:"inputTokens"`
	OutputTokens      int `json:"outputTokens"`
	TotalTokens       int `json:"totalTokens"`
	CachedReadTokens  int `json:"cachedReadTokens"`
	CachedWriteTokens int `json:"cachedWriteTokens"`
}

type promptResult struct {
	StopReason string
	Usage      promptUsage
	Cost       *junieCost
}

type rpcMessage struct {
	ID     json.RawMessage `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
	Result json.RawMessage `json:"result"`
	Error  *rpcError       `json:"error"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type rpcReply struct {
	result json.RawMessage
	err    *rpcError
}

// AcpError is an error returned by the Junie side of the protocol.
type AcpError struct {
	Method  string
	Code    int
	Message string
}

func (e *AcpError) Error() string {
	if e.Code != 0 {
		return fmt.Sprintf("junie %s failed (%d): %s", e.Method, e.Code, e.Message)
	}
	return fmt.Sprintf("junie %s failed: %s", e.Method, e.Message)
}

func (c *acpClient) isRunning() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.cmd != nil
}

type acpClient struct {
	bin   string
	args  []string
	cwd   string
	debug bool
	logf  func(format string, args ...any)

	mu       sync.Mutex // process lifecycle + initialize
	cmd      *exec.Cmd
	stdin    io.WriteCloser
	initDone bool
	closed   bool

	writeMu sync.Mutex

	pendMu  sync.Mutex
	pending map[int64]chan rpcReply
	nextID  int64

	handMu     sync.Mutex
	handlers   map[string]map[int64]func(sessionUpdate)
	nextHandle int64

	tailMu sync.Mutex
	tail   []string
}

func newAcpClient(bin string, extraArgs []string, cwd string, debug bool, logf func(string, ...any)) *acpClient {
	args := []string{"--acp=true", "--skip-update-check", "--allowed-tools="}
	args = append(args, extraArgs...)
	return &acpClient{
		bin:      bin,
		args:     args,
		cwd:      cwd,
		debug:    debug,
		logf:     logf,
		pending:  make(map[int64]chan rpcReply),
		handlers: make(map[string]map[int64]func(sessionUpdate)),
	}
}

func (c *acpClient) logLine(line string) {
	c.tailMu.Lock()
	c.tail = append(c.tail, line)
	if len(c.tail) > stderrTailSize {
		c.tail = c.tail[len(c.tail)-stderrTailSize:]
	}
	c.tailMu.Unlock()
	if c.debug {
		c.logf("junie: %s", line)
	}
}

func (c *acpClient) hint() string {
	c.tailMu.Lock()
	defer c.tailMu.Unlock()
	if len(c.tail) == 0 {
		return ""
	}
	take := c.tail
	if len(take) > 3 {
		take = take[len(take)-3:]
	}
	return ": " + strings.Join(take, " | ")
}

// ensureStarted spawns Junie if it is not running. Caller holds c.mu.
func (c *acpClient) ensureStarted() error {
	if c.closed {
		return errors.New("junie acp client is closed")
	}
	if c.cmd != nil {
		return nil
	}

	cmd := exec.Command(c.bin, c.args...)
	if c.cwd != "" {
		cmd.Dir = c.cwd
	}
	cmd.Env = os.Environ()

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return fmt.Errorf("junie acp: stdin: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return fmt.Errorf("junie acp: stdout: %w", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return fmt.Errorf("junie acp: stderr: %w", err)
	}
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("junie acp: cannot start %q: %w", c.bin, err)
	}

	c.cmd = cmd
	c.stdin = stdin
	c.initDone = false
	go c.readLoop(stdout)
	go c.readStderr(stderr)
	go func() {
		err := cmd.Wait()
		c.markDead(err)
	}()
	return nil
}

func (c *acpClient) readStderr(r io.Reader) {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 0, 16*1024), 1<<20)
	for sc.Scan() {
		if line := strings.TrimRight(sc.Text(), "\r"); strings.TrimSpace(line) != "" {
			c.logLine(line)
		}
	}
}

func (c *acpClient) readLoop(r io.Reader) {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 0, 64*1024), 32<<20)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		c.handleLine(line)
	}
}

// markDead fails every in-flight request, then drops the process handle.
func (c *acpClient) markDead(err error) {
	detail := "unknown error"
	if err != nil {
		detail = err.Error()
	}
	c.failAll(fmt.Errorf("junie acp process ended (%s)%s", detail, c.hint()))

	c.mu.Lock()
	c.cmd = nil
	c.stdin = nil
	c.initDone = false
	c.mu.Unlock()
}

func (c *acpClient) failAll(err error) {
	c.pendMu.Lock()
	pending := c.pending
	c.pending = make(map[int64]chan rpcReply)
	c.pendMu.Unlock()
	for _, ch := range pending {
		select {
		case ch <- rpcReply{err: &rpcError{Code: -32000, Message: err.Error()}}:
		default:
		}
	}
}

func (c *acpClient) handleLine(line string) {
	var msg rpcMessage
	if err := json.Unmarshal([]byte(line), &msg); err != nil {
		c.logLine("unparsed acp output: " + truncate(line, 200))
		return
	}

	switch {
	case msg.Method != "" && len(msg.ID) > 0:
		c.handleAgentRequest(msg)
	case msg.Method != "":
		c.handleNotification(msg)
	default:
		id, err := strconv.ParseInt(string(msg.ID), 10, 64)
		if err != nil {
			return
		}
		c.pendMu.Lock()
		ch := c.pending[id]
		delete(c.pending, id)
		c.pendMu.Unlock()
		if ch == nil {
			return
		}
		ch <- rpcReply{result: msg.Result, err: msg.Error}
	}
}

// handleAgentRequest answers anything Junie asks the client to do. We advertise
// no capabilities, so every such request is refused.
func (c *acpClient) handleAgentRequest(msg rpcMessage) {
	if msg.Method == "session/request_permission" {
		_ = c.writeRaw(map[string]any{
			"jsonrpc": "2.0",
			"id":      msg.ID,
			"result":  map[string]any{"outcome": map[string]any{"outcome": "cancelled"}},
		})
		return
	}
	c.logLine("refused agent request: " + msg.Method)
	_ = c.writeRaw(map[string]any{
		"jsonrpc": "2.0",
		"id":      msg.ID,
		"error":   map[string]any{"code": -32601, "message": "junie-openai does not implement " + msg.Method},
	})
}

func (c *acpClient) handleNotification(msg rpcMessage) {
	if msg.Method != "session/update" {
		if c.debug {
			c.logLine("notification: " + msg.Method)
		}
		return
	}
	var params struct {
		SessionID string          `json:"sessionId"`
		Update    json.RawMessage `json:"update"`
	}
	if err := json.Unmarshal(msg.Params, &params); err != nil || params.SessionID == "" {
		return
	}
	var update sessionUpdate
	if err := json.Unmarshal(params.Update, &update); err != nil {
		return
	}

	c.handMu.Lock()
	registered := c.handlers[params.SessionID]
	handlers := make([]func(sessionUpdate), 0, len(registered))
	for _, h := range registered {
		handlers = append(handlers, h)
	}
	c.handMu.Unlock()
	for _, h := range handlers {
		h(update)
	}
}

func (c *acpClient) addHandler(sessionID string, h func(sessionUpdate)) int64 {
	c.handMu.Lock()
	defer c.handMu.Unlock()
	c.nextHandle++
	id := c.nextHandle
	if c.handlers[sessionID] == nil {
		c.handlers[sessionID] = make(map[int64]func(sessionUpdate))
	}
	c.handlers[sessionID][id] = h
	return id
}

func (c *acpClient) removeHandler(sessionID string, id int64) {
	c.handMu.Lock()
	defer c.handMu.Unlock()
	registered := c.handlers[sessionID]
	if registered == nil {
		return
	}
	delete(registered, id)
	if len(registered) == 0 {
		delete(c.handlers, sessionID)
	}
}

func (c *acpClient) writeRaw(payload any) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	stdin := c.stdin
	if stdin == nil {
		return errors.New("junie acp process is not running")
	}
	data, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	data = append(data, '\n')
	_, err = stdin.Write(data)
	return err
}

func (c *acpClient) notify(method string, params any) error {
	return c.writeRaw(map[string]any{"jsonrpc": "2.0", "method": method, "params": params})
}

func (c *acpClient) request(ctx context.Context, method string, params any) (json.RawMessage, error) {
	if _, ok := ctx.Deadline(); !ok {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, rpcTimeout)
		defer cancel()
	}

	c.pendMu.Lock()
	c.nextID++
	id := c.nextID
	ch := make(chan rpcReply, 1)
	c.pending[id] = ch
	c.pendMu.Unlock()

	drop := func() {
		c.pendMu.Lock()
		delete(c.pending, id)
		c.pendMu.Unlock()
	}

	if err := c.writeRaw(map[string]any{"jsonrpc": "2.0", "id": id, "method": method, "params": params}); err != nil {
		drop()
		return nil, err
	}

	select {
	case reply := <-ch:
		if reply.err != nil {
			return nil, &AcpError{Method: method, Code: reply.err.Code, Message: reply.err.Message}
		}
		return reply.result, nil
	case <-ctx.Done():
		drop()
		return nil, ctx.Err()
	}
}

func (c *acpClient) initialize(ctx context.Context) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.ensureStarted(); err != nil {
		return err
	}
	if c.initDone {
		return nil
	}
	_, err := c.request(ctx, "initialize", map[string]any{
		"protocolVersion":    1,
		"clientCapabilities": map[string]any{},
	})
	if err != nil {
		return fmt.Errorf("junie acp initialize: %w", err)
	}
	c.initDone = true
	return nil
}

func (c *acpClient) newSession(ctx context.Context, dir string) (string, error) {
	if err := c.initialize(ctx); err != nil {
		return "", err
	}
	raw, err := c.request(ctx, "session/new", map[string]any{"cwd": dir, "mcpServers": []any{}})
	if err != nil {
		return "", fmt.Errorf("junie session/new: %w", err)
	}
	var result struct {
		SessionID string `json:"sessionId"`
	}
	if err := json.Unmarshal(raw, &result); err != nil || result.SessionID == "" {
		return "", errors.New("junie session/new: no sessionId in response")
	}
	return result.SessionID, nil
}

func (c *acpClient) setModel(ctx context.Context, sessionID, model string) error {
	_, err := c.request(ctx, "session/set_model", map[string]any{"sessionId": sessionID, "modelId": model})
	return err
}

func (c *acpClient) setConfigOption(ctx context.Context, sessionID, configID, value string) error {
	_, err := c.request(ctx, "session/set_config_option", map[string]any{
		"sessionId": sessionID,
		"configId":  configID,
		"value":     value,
	})
	return err
}

func (c *acpClient) deleteSession(ctx context.Context, sessionID string) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	_, _ = c.request(ctx, "session/delete", map[string]any{"sessionId": sessionID})
}

// PromptOptions describes one turn: which model, where, and what to say.
type PromptOptions struct {
	Cwd          string
	Model        string
	Blocks       []promptBlock
	BraveMode    string
	KeepSession  bool
	OnUpdate     func(sessionUpdate)
	OnCost       func(junieCost)
	SystemPrompt string
}

// Prompt runs one Junie turn in a fresh session and returns its final answer.
func (c *acpClient) Prompt(ctx context.Context, opts PromptOptions) (promptResult, error) {
	var out promptResult

	cwd := opts.Cwd
	if cwd == "" {
		cwd = c.cwd
	}

	sessionID, err := c.newSession(ctx, cwd)
	if err != nil {
		return out, err
	}

	if opts.Model != "" {
		if err := c.setModel(ctx, sessionID, opts.Model); err != nil {
			c.deleteSession(ctx, sessionID)
			return out, err
		}
	}

	if opts.BraveMode != "" && opts.BraveMode != "default" {
		// Older builds may not expose the option; not fatal.
		_ = c.setConfigOption(ctx, sessionID, "brave_mode", opts.BraveMode)
	}

	handler := func(update sessionUpdate) {
		if update.SessionUpdate == "usage_update" && update.Cost != nil {
			out.Cost = update.Cost
			if opts.OnCost != nil {
				opts.OnCost(*update.Cost)
			}
		}
		if opts.OnUpdate != nil {
			opts.OnUpdate(update)
		}
	}
	handleID := c.addHandler(sessionID, handler)
	defer c.removeHandler(sessionID, handleID)

	if !opts.KeepSession {
		defer c.deleteSession(ctx, sessionID)
	}

	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-ctx.Done():
			_ = c.notify("session/cancel", map[string]any{"sessionId": sessionID})
			time.Sleep(cancelGrace)
		case <-done:
		}
	}()

	raw, err := c.request(ctx, "session/prompt", map[string]any{
		"sessionId": sessionID,
		"prompt":    opts.Blocks,
	})
	if err != nil {
		return out, err
	}

	var result struct {
		StopReason string      `json:"stopReason"`
		Usage      promptUsage `json:"usage"`
	}
	if err := json.Unmarshal(raw, &result); err != nil {
		return out, fmt.Errorf("junie session/prompt: bad response: %w", err)
	}
	out.StopReason = result.StopReason
	if out.StopReason == "" {
		out.StopReason = "end_turn"
	}
	out.Usage = result.Usage
	return out, nil
}

func (c *acpClient) Close() {
	c.mu.Lock()
	c.closed = true
	cmd := c.cmd
	c.cmd = nil
	c.stdin = nil
	c.initDone = false
	c.mu.Unlock()

	c.failAll(errors.New("junie acp client closed"))
	if cmd == nil || cmd.Process == nil {
		return
	}
	_ = cmd.Process.Signal(os.Interrupt)
	go func() {
		time.Sleep(2 * time.Second)
		_ = cmd.Process.Kill()
	}()
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "..."
}
