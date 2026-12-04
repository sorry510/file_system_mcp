package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"encoding/pem"
	"errors"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const (
	testDeviceKey = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	testMarker    = "f4e5a763-c0cd-4b76-8627-7e778d4592ae"
)

func (g gatewayFixture) openMCP(t *testing.T, ctx context.Context) (string, *mcp.ClientSession) {
	t.Helper()
	resp, err := g.client.PostForm(g.origin+tokenPath, g.tokenParams(g.issueCode(t)))
	var token struct {
		Access string `json:"access_token"`
	}
	decodeJSON(t, checkResponse(t, resp, err, http.StatusOK), &token)
	client := mcp.NewClient(&mcp.Implementation{Name: "agent-test", Version: "0.1.0"}, nil)
	session, err := client.Connect(ctx, &mcp.StreamableClientTransport{
		Endpoint:             g.origin + mcpPath,
		DisableStandaloneSSE: true,
		HTTPClient:           &http.Client{Transport: bearerTransport{token: token.Access, base: g.client.Transport}},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = session.Close() })
	return token.Access, session
}

func (g gatewayFixture) agentURL() string {
	return "wss://" + strings.TrimPrefix(g.origin, "https://") + agentPath
}

func (g gatewayFixture) dialAgent(ctx context.Context, key string) (*websocket.Conn, *http.Response, error) {
	headers := http.Header{}
	if key != "" {
		headers.Set("Authorization", "Bearer "+key)
	}
	return websocket.Dial(ctx, g.agentURL(), &websocket.DialOptions{HTTPClient: g.client, HTTPHeader: headers})
}

type toolOutcome struct {
	result *mcp.CallToolResult
	err    error
}

func callMacPing(ctx context.Context, session *mcp.ClientSession) toolOutcome {
	return callDeviceTool(ctx, session, macPingTool, nil)
}

func callDeviceTool(ctx context.Context, session *mcp.ClientSession, name string, args map[string]any) toolOutcome {
	result, err := session.CallTool(ctx, &mcp.CallToolParams{Name: name, Arguments: args})
	return toolOutcome{result, err}
}

func startMacPing(ctx context.Context, session *mcp.ClientSession) <-chan toolOutcome {
	result := make(chan toolOutcome, 1)
	go func() { result <- callMacPing(ctx, session) }()
	return result
}

func (o toolOutcome) hasError(code string) bool {
	if o.err != nil || o.result == nil || !o.result.IsError || len(o.result.Content) != 1 {
		return false
	}
	message, ok := o.result.Content[0].(*mcp.TextContent)
	return ok && message.Text == code
}

func requireToolError(t *testing.T, outcome toolOutcome, code string) {
	t.Helper()
	if !outcome.hasError(code) {
		t.Fatalf("expected tool error %s, got result %#v and error %v", code, outcome.result, outcome.err)
	}
}

func requireMarker(t *testing.T, outcome toolOutcome, expected string) {
	t.Helper()
	if outcome.err != nil || outcome.result == nil || outcome.result.IsError {
		t.Fatalf("mac_ping failed: result %#v, error %v", outcome.result, outcome.err)
	}
	content, ok := outcome.result.StructuredContent.(map[string]any)
	platform, _ := content["platform"].(string)
	if !ok || content["status"] != "ok" || content["marker"] != expected || platform == "" {
		t.Fatalf("unexpected mac_ping result: %#v", outcome.result.StructuredContent)
	}
}

func TestDeviceRelay(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	g := newTestGateway(t, testDeviceKey)
	oauthToken, session := g.openMCP(t, ctx)
	listed, err := session.ListTools(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.ContainsFunc(listed.Tools, func(tool *mcp.Tool) bool {
		return tool.Name == macPingTool && tool.Annotations != nil && tool.Annotations.ReadOnlyHint
	}) {
		t.Fatal("MCP did not advertise mac_ping as a read-only tool")
	}
	for _, invalidKey := range []string{"", strings.Repeat("c4", 32), oauthToken} {
		conn, resp, err := g.dialAgent(ctx, invalidKey)
		if conn != nil {
			_ = conn.CloseNow()
		}
		if err == nil || resp == nil || resp.StatusCode != http.StatusUnauthorized {
			t.Fatal("the agent accepted a missing, incorrect, or OAuth credential")
		}
		_ = resp.Body.Close()
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, g.origin+mcpPath, strings.NewReader("{}"))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+testDeviceKey)
	resp, err := g.client.Do(req)
	checkResponse(t, resp, err, http.StatusUnauthorized)

	requireToolError(t, callMacPing(ctx, session), "DEVICE_OFFLINE")
	conn, _, err := g.dialAgent(ctx, testDeviceKey)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.CloseNow()
	requireToolError(t, callMacPing(ctx, session), "DEVICE_OFFLINE")
	second, resp, err := g.dialAgent(ctx, testDeviceKey)
	if second != nil {
		_ = second.CloseNow()
	}
	if err == nil || resp == nil || resp.StatusCode != http.StatusConflict {
		t.Fatal("the gateway accepted a second agent")
	}
	_ = resp.Body.Close()

	if err := wsjson.Write(ctx, conn, agentMessage{Type: "ready", LocalApproval: true, NativeCommands: true}); err != nil {
		t.Fatal(err)
	}
	requests := make(chan agentRequest)
	go func() {
		defer close(requests)
		for {
			var request agentRequest
			if err := wsjson.Read(ctx, conn, &request); err != nil {
				return
			}
			select {
			case requests <- request:
			case <-ctx.Done():
				return
			}
		}
	}()
	// WebSocket frames are ordered, so this pong confirms the gateway read ready.
	if err := conn.Ping(ctx); err != nil {
		t.Fatal(err)
	}
	nextRequest := func(tool string) agentRequest {
		t.Helper()
		select {
		case request, ok := <-requests:
			if !ok || request.Type != "call" || request.Tool != tool ||
				request.ID == "" || request.ExpiresAt <= time.Now().UnixMilli() {
				t.Fatalf("invalid device request: %+v", request)
			}
			return request
		case <-ctx.Done():
			t.Fatal("no request reached the device")
			return agentRequest{}
		}
	}
	reply := func(id, marker string) {
		t.Helper()
		result, err := json.Marshal(macPingResult{Status: "ok", Platform: "darwin", Marker: marker})
		if err != nil {
			t.Fatal(err)
		}
		if err := wsjson.Write(ctx, conn, agentMessage{
			Type: "result", ID: id, Result: result,
		}); err != nil {
			t.Fatal(err)
		}
	}

	initial := startMacPing(ctx, session)
	request := nextRequest(macPingTool)
	requireToolError(t, callMacPing(ctx, session), "DEVICE_BUSY")
	reply(request.ID, testMarker)
	requireMarker(t, <-initial, testMarker)

	bad := startMacPing(ctx, session)
	reply(nextRequest(macPingTool).ID, "invalid-marker")
	requireToolError(t, <-bad, "INVALID_DEVICE_RESULT")

	badProcess := make(chan toolOutcome, 1)
	go func() {
		badProcess <- callDeviceTool(ctx, session, startProcessTool, map[string]any{"command": "uname -s"})
	}()
	if err := wsjson.Write(ctx, conn, agentMessage{
		Type:   "result",
		ID:     nextRequest(startProcessTool).ID,
		Result: json.RawMessage(`{"status":"running","output_bytes":0}`),
	}); err != nil {
		t.Fatal(err)
	}
	requireToolError(t, <-badProcess, "OUTCOME_UNKNOWN")

	timedOut := startMacPing(ctx, session)
	old := nextRequest(macPingTool)
	requireToolError(t, <-timedOut, "DEVICE_TIMEOUT")
	fresh := startMacPing(ctx, session)
	next := nextRequest(macPingTool)
	if next.ID == old.ID {
		t.Fatal("the gateway reused a device request ID")
	}
	reply(old.ID, "1ef4a48b-df4b-4f46-ba5a-858991aece3e")
	reply(next.ID, testMarker)
	requireMarker(t, <-fresh, testMarker)

	cancelCtx, stopWaiting := context.WithCancel(ctx)
	waiting := startMacPing(cancelCtx, session)
	_ = nextRequest(macPingTool)
	stopWaiting()
	if outcome := <-waiting; !errors.Is(outcome.err, context.Canceled) {
		t.Fatalf("canceled request returned %v", outcome.err)
	}
	requireToolError(t, callMacPing(ctx, session), "DEVICE_BUSY")
	_ = conn.CloseNow()
	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
	for {
		outcome := callMacPing(ctx, session)
		if !outcome.hasError("DEVICE_BUSY") {
			requireToolError(t, outcome, "DEVICE_OFFLINE")
			break
		}
		<-ticker.C
	}
}

func TestLegacyAgentCannotAccessDataTools(t *testing.T) {
	for _, check := range []struct {
		name          string
		localApproval bool
		tool          string
		args          map[string]any
	}{
		{"before local approvals", false, readFileTool, map[string]any{"path": "test.txt"}},
		{"before native commands", true, startProcessTool, map[string]any{"command": "uname -s"}},
	} {
		t.Run(check.name, func(t *testing.T) {
			g := newTestGateway(t, testDeviceKey)
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			_, session := g.openMCP(t, ctx)
			conn, _, err := g.dialAgent(ctx, testDeviceKey)
			if err != nil {
				t.Fatal(err)
			}
			defer conn.CloseNow()
			if err := wsjson.Write(ctx, conn, agentMessage{Type: "ready", LocalApproval: check.localApproval}); err != nil {
				t.Fatal(err)
			}
			for {
				outcome := callDeviceTool(ctx, session, check.tool, check.args)
				if !outcome.hasError("DEVICE_OFFLINE") {
					requireToolError(t, outcome, "AGENT_UPGRADE_REQUIRED")
					return
				}
				select {
				case <-ctx.Done():
					t.Fatal("the gateway did not accept the legacy agent")
				case <-time.After(25 * time.Millisecond):
				}
			}
		})
	}
}

func TestMacCLIThroughGateway(t *testing.T) {
	g, node, cert := newCLITestGateway(t)
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	_, session := g.openMCP(t, ctx)

	markers, stop := g.startCLI(t, ctx, node, cert)
	first := nextCLIMarker(t, ctx, markers)
	waitForCLIPing(t, ctx, session, first)
	requireToolError(t, callDeviceTool(ctx, session, readFileTool, map[string]any{"path": "notes.txt"}), "WORKSPACE_DISABLED")
	requireToolError(t, callDeviceTool(ctx, session, startProcessTool, map[string]any{"command": "uname -s"}), "APPROVAL_REQUIRED")
	requireToolError(t, callDeviceTool(ctx, session, desktopSnapshotTool, nil), "DESKTOP_DISABLED")
	select {
	case conn := <-g.agentConnections:
		_ = conn.Close()
	case <-ctx.Done():
		t.Fatal("the gateway did not record the CLI connection")
	}
	requireToolError(t, callMacPing(ctx, session), "DEVICE_OFFLINE")
	if reconnected := nextCLIMarker(t, ctx, markers); reconnected != first {
		t.Fatal("the running CLI changed its marker after reconnecting")
	}
	waitForCLIPing(t, ctx, session, first)

	stop()
	requireToolError(t, callMacPing(ctx, session), "DEVICE_OFFLINE")

	markers, _ = g.startCLI(t, ctx, node, cert)
	second := nextCLIMarker(t, ctx, markers)
	if second == first {
		t.Fatal("the restarted CLI reported the previous probe marker")
	}
	waitForCLIPing(t, ctx, session, second)
}

func newCLITestGateway(t *testing.T) (gatewayFixture, string, string) {
	t.Helper()
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node.js is required for the CLI integration test")
	}
	node, err = filepath.Abs(node)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat("../node_modules/ws/package.json"); errors.Is(err, os.ErrNotExist) {
		t.Skip("run npm ci at the project root for the CLI integration test")
	} else if err != nil {
		t.Fatal(err)
	}
	g := newTestGateway(t, testDeviceKey)
	cert := filepath.Join(t.TempDir(), "gateway.pem")
	if err := os.WriteFile(cert, pem.EncodeToMemory(&pem.Block{
		Type: "CERTIFICATE", Bytes: g.server.Certificate().Raw,
	}), 0600); err != nil {
		t.Fatal(err)
	}
	return g, node, cert
}

func (g gatewayFixture) startCLI(t *testing.T, ctx context.Context, node, certificate string, settings ...string) (<-chan string, func()) {
	t.Helper()
	return g.startTestCLI(t, ctx, node, certificate, nil, settings...)
}

func (g gatewayFixture) startTestCLI(t *testing.T, ctx context.Context, node, certificate string, authorize func(string) string, settings ...string) (<-chan string, func()) {
	t.Helper()
	command := []string{node, "../bin/cli.js", "remote"}
	if authorize != nil {
		if _, err := exec.LookPath("script"); err != nil {
			t.Skip("script is required to test approval in a terminal")
		}
		switch runtime.GOOS {
		case "darwin":
			command = append([]string{"script", "-q", "/dev/null"}, command...)
		case "linux":
			command = []string{"script", "-q", "-e", "-c", `exec "$MAC_MCP_TEST_NODE" ../bin/cli.js remote`, "/dev/null"}
		default:
			t.Skip("terminal approval integration uses script on macOS or Linux")
		}
	}
	childCtx, cancel := context.WithCancel(ctx)
	cmd := exec.CommandContext(childCtx, command[0], command[1:]...)
	cmd.Env = append(cmd.Environ(),
		"MAC_MCP_URL="+g.agentURL(), "MAC_MCP_DEVICE_KEY="+testDeviceKey,
		"NODE_EXTRA_CA_CERTS="+certificate,
		"MAC_MCP_TEST_NODE="+node,
		"MAC_MCP_WORKSPACE=", "MAC_MCP_WRITE_WORKSPACE=",
		"MAC_MCP_DESKTOP_HELPER=", "MAC_MCP_DESKTOP_BUNDLE_ID=", "MAC_MCP_DESKTOP_WINDOW_TITLE=",
	)
	cmd.Env = append(cmd.Env, settings...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	var terminalInput interface{ Write([]byte) (int, error) }
	if authorize != nil {
		input, err := cmd.StdinPipe()
		if err != nil {
			cancel()
			t.Fatal(err)
		}
		terminalInput = input
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		cancel()
		t.Fatal(err)
	}
	markers := make(chan string, 1)
	scanned := make(chan struct{})
	go func() {
		defer close(scanned)
		defer close(markers)
		scanner := bufio.NewScanner(stdout)
		for scanner.Scan() {
			line := scanner.Text()
			if _, marker, ok := strings.Cut(line, "Probe marker: "); ok {
				select {
				case markers <- marker:
				default:
				}
			}
			if terminalInput != nil {
				if prompt, ok := strings.CutPrefix(line, "The result may be sent to the remote AI. Enter "); ok {
					code, _, _ := strings.Cut(prompt, " within ")
					_, _ = terminalInput.Write([]byte(authorize(code) + "\n"))
				}
			}
		}
	}()
	stop := sync.OnceFunc(func() {
		cancel()
		<-scanned
		_ = cmd.Wait()
		if t.Failed() {
			t.Logf("Mac CLI stderr: %s", stderr.String())
		}
	})
	t.Cleanup(stop)
	return markers, stop
}

func nextCLIMarker(t *testing.T, ctx context.Context, markers <-chan string) string {
	t.Helper()
	select {
	case marker, ok := <-markers:
		if ok {
			return marker
		}
	case <-ctx.Done():
	}
	t.Fatal("the Mac CLI did not connect")
	return ""
}

func waitForCLIPing(t *testing.T, ctx context.Context, session *mcp.ClientSession, marker string) {
	t.Helper()
	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
	for {
		outcome := callMacPing(ctx, session)
		if !outcome.hasError("DEVICE_OFFLINE") {
			requireMarker(t, outcome, marker)
			return
		}
		select {
		case <-ctx.Done():
			t.Fatal("the CLI connected without becoming available to MCP")
		case <-ticker.C:
		}
	}
}
