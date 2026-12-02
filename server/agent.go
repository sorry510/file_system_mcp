package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

const (
	agentPath      = "/agent"
	macPingTool    = "mac_ping"
	agentReadyWait = 5 * time.Second
	agentPingEvery = 20 * time.Second
	agentPongWait  = 5 * time.Second
	deviceCallWait = 5 * time.Second
)

var (
	errDeviceOffline = errors.New("DEVICE_OFFLINE")
	errDeviceBusy    = errors.New("DEVICE_BUSY")
	errDeviceTimeout = errors.New("DEVICE_TIMEOUT")
	errDeviceResult  = errors.New("INVALID_DEVICE_RESULT")
	markerPattern    = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
	platformPattern  = regexp.MustCompile(`^[a-z0-9]{1,16}$`)
)

type agentRelay struct {
	key     []byte
	mu      sync.Mutex
	current *agentSession
}

type agentSession struct {
	conn    *websocket.Conn
	ctx     context.Context
	pending *deviceCall
}

type deviceCall struct {
	id       string
	deadline time.Time
	reply    chan agentMessage
}

type agentRequest struct {
	Type      string   `json:"type"`
	ID        string   `json:"id"`
	Tool      string   `json:"tool"`
	Args      struct{} `json:"args"`
	ExpiresAt int64    `json:"expires_at"`
}

type agentMessage struct {
	Type   string         `json:"type"`
	ID     string         `json:"id"`
	Result *macPingResult `json:"result,omitempty"`
	Error  *struct {
		Code string `json:"code"`
	} `json:"error,omitempty"`
}

type macPingResult struct {
	Status   string `json:"status"`
	Platform string `json:"platform"`
	Marker   string `json:"marker"`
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
	conn.SetReadLimit(4 << 10)

	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	readyCtx, cancel := context.WithTimeout(ctx, agentReadyWait)
	message, err := readAgentMessage(readyCtx, conn)
	cancel()
	if err != nil || message.Type != "ready" {
		return
	}
	a.mu.Lock()
	session.conn = conn
	session.ctx = ctx
	a.mu.Unlock()

	log.Print("Mac agent ready")
	defer log.Print("Mac agent disconnected")
	go keepAgentAlive(ctx, conn)
	for {
		message, err := readAgentMessage(ctx, conn)
		if err != nil || message.Type != "result" {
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

func keepAgentAlive(ctx context.Context, conn *websocket.Conn) {
	ticker := time.NewTicker(agentPingEvery)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			pingCtx, cancel := context.WithTimeout(ctx, agentPongWait)
			err := conn.Ping(pingCtx)
			cancel()
			if err != nil {
				_ = conn.CloseNow()
				return
			}
		}
	}
}

func (a *agentRelay) ping(ctx context.Context) (macPingResult, error) {
	if err := ctx.Err(); err != nil {
		return macPingResult{}, err
	}
	a.mu.Lock()
	session := a.current
	if session == nil || session.conn == nil || session.ctx.Err() != nil {
		a.mu.Unlock()
		return macPingResult{}, errDeviceOffline
	}
	if session.pending != nil {
		a.mu.Unlock()
		return macPingResult{}, errDeviceBusy
	}
	call := &deviceCall{
		id:       rand.Text(),
		deadline: time.Now().Add(deviceCallWait),
		reply:    make(chan agentMessage, 1),
	}
	session.pending = call
	a.mu.Unlock()

	type outcome struct {
		result macPingResult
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
		return macPingResult{}, ctx.Err()
	}
}

func (s *agentSession) exchange(call *deviceCall) (macPingResult, error) {
	ctx, cancel := context.WithDeadline(s.ctx, call.deadline)
	defer cancel()
	if err := wsjson.Write(ctx, s.conn, agentRequest{
		Type: "call", ID: call.id, Tool: macPingTool, ExpiresAt: call.deadline.UnixMilli(),
	}); err == nil {
		select {
		case reply := <-call.reply:
			return reply.pingResult()
		case <-ctx.Done():
		}
	}
	if s.ctx.Err() == nil && errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return macPingResult{}, errDeviceTimeout
	}
	return macPingResult{}, errDeviceOffline
}

func (message agentMessage) pingResult() (macPingResult, error) {
	if result := message.Result; message.Error == nil && result != nil &&
		result.Status == "ok" && markerPattern.MatchString(result.Marker) && platformPattern.MatchString(result.Platform) {
		return *result, nil
	}
	if message.Result == nil && message.Error != nil {
		switch message.Error.Code {
		case "CALL_EXPIRED", "INVALID_ARGUMENTS", "UNSUPPORTED_TOOL":
			return macPingResult{}, errors.New(message.Error.Code)
		}
	}
	return macPingResult{}, errDeviceResult
}
