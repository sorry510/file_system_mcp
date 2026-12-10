package main

import (
	"context"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

const (
	agentPath           = "/agent"
	toolProtocolVersion = 3
	agentReadyWait      = 5 * time.Second
	agentPingEvery      = 15 * time.Second
	agentPongWait       = 12 * time.Second
	deviceCallWait      = 5 * time.Second
	fileCallWait        = 25 * time.Second
	processCallWait     = 55 * time.Second
	desktopCallWait     = 8 * time.Second
	maxDeviceArgs       = 60 << 10
)

type deviceError string

func (code deviceError) Error() string { return string(code) }

const (
	errDeviceOffline deviceError = "DEVICE_OFFLINE"
	errAgentUpgrade  deviceError = "AGENT_UPGRADE_REQUIRED"
	errDeviceBusy    deviceError = "DEVICE_BUSY"
	errDeviceTimeout deviceError = "DEVICE_TIMEOUT"
	errDeviceResult  deviceError = "INVALID_DEVICE_RESULT"
	errUnknownResult deviceError = "OUTCOME_UNKNOWN"
)

type agentRelay struct {
	key     []byte
	mu      sync.Mutex
	current *agentSession
}

type agentSession struct {
	conn                *websocket.Conn
	ctx                 context.Context
	toolProtocolVersion int
	nativeCommands      bool
	shellCommands       bool
	durableTasks        bool
	pending             *deviceCall
}

type deviceCall struct {
	id       string
	tool     string
	args     any
	deadline time.Time
	reply    chan agentMessage
}

type agentRequest struct {
	Type      string `json:"type"`
	ID        string `json:"id"`
	Tool      string `json:"tool"`
	Args      any    `json:"args"`
	ExpiresAt int64  `json:"expires_at"`
}

type agentMessage struct {
	Type                string           `json:"type"`
	ID                  string           `json:"id"`
	ToolProtocolVersion int              `json:"tool_protocol_version,omitempty"`
	NativeCommands      bool             `json:"native_commands,omitempty"`
	ShellCommands       bool             `json:"shell_commands,omitempty"`
	DurableTasks        bool             `json:"durable_tasks,omitempty"`
	ConnectionID        string           `json:"connection_id,omitempty"`
	Result              json.RawMessage  `json:"result,omitempty"`
	Log                 *agentProcessLog `json:"log,omitempty"`
	Error               *struct {
		Code string `json:"code"`
	} `json:"error,omitempty"`
}

func newAgentRelay(configuredKey string, ownerKey []byte) (*agentRelay, error) {
	configuredKey = strings.TrimSpace(configuredKey)
	if configuredKey == "" {
		return nil, nil
	}
	key, err := hex.DecodeString(configuredKey)
	if err != nil || len(key) != 32 {
		return nil, errors.New("MAC_MCP_DEVICE_KEY must contain 32 random bytes encoded as hex")
	}
	if subtle.ConstantTimeCompare(key, ownerKey) == 1 {
		return nil, errors.New("MAC_MCP_DEVICE_KEY must differ from MCP_OWNER_KEY")
	}
	return &agentRelay{key: key}, nil
}

func (a *agentRelay) accept(w http.ResponseWriter, r *http.Request) {
	authorization := r.Header.Values("Authorization")
	if len(authorization) != 1 || !a.validBearer(authorization[0]) {
		w.Header().Set("WWW-Authenticate", `Bearer realm="mac-agent"`)
		http.Error(w, "invalid device credential", http.StatusUnauthorized)
		return
	}

	a.mu.Lock()
	if a.current != nil {
		a.mu.Unlock()
		http.Error(w, "a device is already connected", http.StatusConflict)
		return
	}
	session := &agentSession{}
	a.current = session
	a.mu.Unlock()
	defer func() {
		a.mu.Lock()
		a.current = nil
		a.mu.Unlock()
	}()

	conn, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	defer conn.CloseNow()
	conn.SetReadLimit(512 << 10)

	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	readyCtx, cancel := context.WithTimeout(ctx, agentReadyWait)
	message, err := readAgentMessage(readyCtx, conn)
	cancel()
	if err != nil || message.Type != "ready" {
		log.Printf("Mac agent handshake ended source=%s close_code=%d", agentReadSource(err), websocket.CloseStatus(err))
		return
	}
	a.mu.Lock()
	session.conn = conn
	session.ctx = ctx
	session.toolProtocolVersion = message.ToolProtocolVersion
	session.nativeCommands = message.NativeCommands
	session.shellCommands = message.ShellCommands
	session.durableTasks = message.DurableTasks
	a.mu.Unlock()

	connectionID := "-"
	if markerPattern.MatchString(message.ConnectionID) {
		connectionID = message.ConnectionID
	}
	connectedAt := time.Now()
	log.Printf("Mac agent ready id=%s", connectionID)
	go keepAgentAlive(ctx, conn, connectionID, agentPingEvery, agentPongWait)
	disconnectSource := "invalid_message"
	closeCode := websocket.StatusCode(-1)
	defer func() {
		log.Printf("Mac agent disconnected id=%s source=%s close_code=%d connected_ms=%d",
			connectionID, disconnectSource, closeCode, time.Since(connectedAt).Milliseconds())
	}()
	var logWindow time.Time
	var logCount int
	for {
		message, err := readAgentMessage(ctx, conn)
		if err != nil {
			disconnectSource = agentReadSource(err)
			closeCode = websocket.CloseStatus(err)
			return
		}
		if message.Type == "log" {
			if time.Since(logWindow) >= time.Second {
				logWindow = time.Now()
				logCount = 0
			}
			if logCount < 20 && message.Log != nil && message.ID == "" && message.Error == nil && len(message.Result) == 0 {
				logCount++
				message.Log.write()
			}
			continue
		}
		if message.Type != "result" || message.Log != nil {
			return
		}
		a.mu.Lock()
		if pending := session.pending; pending != nil && pending.id == message.ID && time.Now().Before(pending.deadline) {
			select {
			case pending.reply <- message:
			default:
			}
		}
		a.mu.Unlock()
	}
}

func (a *agentRelay) validBearer(authorization string) bool {
	fields := strings.Fields(authorization)
	if len(fields) != 2 || !strings.EqualFold(fields[0], "Bearer") || len(fields[1]) != hex.EncodedLen(len(a.key)) {
		return false
	}
	key, err := hex.DecodeString(fields[1])
	return err == nil && subtle.ConstantTimeCompare(a.key, key) == 1
}

func readAgentMessage(ctx context.Context, conn *websocket.Conn) (agentMessage, error) {
	kind, data, err := conn.Read(ctx)
	if err != nil {
		return agentMessage{}, err
	}
	if kind != websocket.MessageText {
		return agentMessage{}, errors.New("expected a JSON text message")
	}
	var message agentMessage
	err = json.Unmarshal(data, &message)
	return message, err
}

func agentReadSource(err error) string {
	if err == nil {
		return "invalid_message"
	}
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return "read_timeout"
	case websocket.CloseStatus(err) != -1:
		return "close_frame"
	case errors.Is(err, syscall.ECONNRESET), errors.Is(err, syscall.EPIPE):
		return "transport_reset"
	case errors.Is(err, io.EOF), errors.Is(err, io.ErrUnexpectedEOF):
		return "transport_eof"
	case errors.Is(err, context.Canceled), errors.Is(err, net.ErrClosed):
		return "connection_closed"
	default:
		return "read_error"
	}
}

func keepAgentAlive(ctx context.Context, conn *websocket.Conn, connectionID string, interval, timeout time.Duration) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	missed := 0
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			pingCtx, cancel := context.WithTimeout(ctx, timeout)
			err := conn.Ping(pingCtx)
			cancel()
			if err == nil {
				missed = 0
				continue
			}
			if ctx.Err() != nil {
				return
			}
			if errors.Is(err, context.DeadlineExceeded) {
				missed++
				log.Printf("Mac agent heartbeat timeout id=%s missed=%d", connectionID, missed)
				if missed < 2 {
					continue
				}
			} else {
				log.Printf("Mac agent heartbeat ended id=%s source=%s", connectionID, agentReadSource(err))
			}
			_ = conn.CloseNow()
			return
		}
	}
}

func (a *agentRelay) call(ctx context.Context, tool string, args any) (json.RawMessage, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	wireArgs, err := json.Marshal(args)
	if err != nil || len(wireArgs) > maxDeviceArgs {
		return nil, deviceError("INVALID_ARGUMENTS")
	}
	a.mu.Lock()
	session := a.current
	if session == nil || session.conn == nil || session.ctx.Err() != nil {
		a.mu.Unlock()
		return nil, errDeviceOffline
	}
	if tool != macPingTool && session.toolProtocolVersion != toolProtocolVersion {
		a.mu.Unlock()
		return nil, errAgentUpgrade
	}
	if isProcessTool(tool) && (!session.nativeCommands || !session.shellCommands || !session.durableTasks) {
		a.mu.Unlock()
		return nil, errAgentUpgrade
	}
	if session.pending != nil {
		a.mu.Unlock()
		return nil, errDeviceBusy
	}
	timeout := deviceCallWait
	switch tool {
	case writePDFTool, writeFileTool, editBlockTool, moveFileTool:
		timeout = fileCallWait
	case readFileTool:
		if args, ok := args.(readFileArgs); ok && args.IsURL {
			timeout = fileCallWait
		}
	case startProcessTool, readProcessTool, interactProcessTool, stopProcessTool, listSessionsTool, listMacProcessesTool, killProcessTool:
		timeout = processCallWait
	case desktopSnapshotTool, desktopClickTool:
		timeout = desktopCallWait
	}
	call := &deviceCall{
		id:       callID(ctx),
		tool:     tool,
		args:     json.RawMessage(wireArgs),
		deadline: time.Now().Add(timeout),
		reply:    make(chan agentMessage, 1),
	}
	session.pending = call
	a.mu.Unlock()

	type outcome struct {
		result json.RawMessage
		err    error
	}
	finished := make(chan outcome, 1)
	// Keep the device call in flight until its own deadline even when MCP stops waiting.
	go func() {
		result, err := session.exchange(call)
		a.mu.Lock()
		session.pending = nil
		a.mu.Unlock()
		finished <- outcome{result: result, err: err}
	}()
	select {
	case outcome := <-finished:
		return outcome.result, outcome.err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (s *agentSession) exchange(call *deviceCall) (json.RawMessage, error) {
	ctx, cancel := context.WithDeadline(s.ctx, call.deadline)
	defer cancel()
	if s.ctx.Err() != nil {
		return nil, errDeviceOffline
	}
	if err := wsjson.Write(ctx, s.conn, agentRequest{
		Type: "call", ID: call.id, Tool: call.tool, Args: call.args, ExpiresAt: call.deadline.UnixMilli(),
	}); err == nil {
		select {
		case reply := <-call.reply:
			result, err := reply.payload()
			if err == errDeviceResult && isDeviceAction(call.tool) {
				return nil, errUnknownResult
			}
			return result, err
		case <-ctx.Done():
		}
	}
	// A write error can occur after the Mac received the frame.
	if isDeviceAction(call.tool) {
		return nil, errUnknownResult
	}
	if s.ctx.Err() == nil && errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return nil, errDeviceTimeout
	}
	return nil, errDeviceOffline
}

func (message agentMessage) payload() (json.RawMessage, error) {
	if message.Error == nil && len(message.Result) > 0 {
		return message.Result, nil
	}
	if len(message.Result) == 0 && message.Error != nil {
		switch message.Error.Code {
		case "APPROVAL_REQUIRED", "APPROVAL_DENIED", "APPROVAL_TIMEOUT":
			// Older Mac clients can still require a terminal prompt.
			return nil, deviceError(message.Error.Code)
		case "CALL_EXPIRED", "INVALID_ARGUMENTS", "UNSUPPORTED_TOOL", "DEVICE_BUSY",
			"WORKSPACE_DISABLED", "INVALID_PATH", "PATH_NOT_FOUND", "PATH_SYMLINK", "PATH_CHANGED",
			"NOT_DIRECTORY", "NOT_REGULAR_FILE", "DIRECTORY_TOO_LARGE", "FILE_TOO_LARGE", "INVALID_UTF8", "FILE_ACCESS_DENIED", "FILE_IO_ERROR",
			"WORKSPACE_WRITE_DISABLED", "WRITE_PATH_DENIED", "UNSUPPORTED_FILE_TYPE", "PATH_HARDLINK", "EDIT_CONFLICT", "DESTINATION_EXISTS", "CROSS_DEVICE_MOVE",
			"INVALID_DOCUMENT", "SHEET_NOT_FOUND", "INVALID_IMAGE", "PAGE_ITEM_TOO_LARGE", "URL_NOT_ALLOWED", "URL_FETCH_FAILED",
			"PDF_RENDERER_UNAVAILABLE", "PDF_RENDER_FAILED",
			"SENSITIVE_PATH", "INVALID_SEARCH_PATTERN", "SEARCH_NOT_FOUND", "SEARCH_SESSION_LIMIT",
			"COMMAND_DENIED", "SHELL_UNSUPPORTED", "COMMAND_RUNTIME_UNAVAILABLE", "COMMAND_START_FAILED", "COMMAND_FAILED",
			"PROCESS_NOT_FOUND", "PROCESS_INPUT_CLOSED", "PROCESS_LIMIT", "PROCESS_STORE_ERROR", "PROCESS_ID_AMBIGUOUS",
			"DESKTOP_DISABLED", "DESKTOP_HELPER_FAILED", "DESKTOP_SESSION_INACTIVE",
			"SCREEN_PERMISSION_DENIED", "ACCESSIBILITY_PERMISSION_DENIED", "WINDOW_UNAVAILABLE", "WINDOW_CHANGED",
			"SCREEN_CAPTURE_FAILED", "INVALID_SNAPSHOT", "CONTROL_UNAVAILABLE", "OUTCOME_UNKNOWN":
			return nil, deviceError(message.Error.Code)
		}
	}
	return nil, errDeviceResult
}
