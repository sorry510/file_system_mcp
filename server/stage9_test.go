package main

import (
	"bytes"
	"context"
	"io"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type bufferedProcessLogs struct {
	mu   sync.Mutex
	data bytes.Buffer
}

func (logs *bufferedProcessLogs) Write(data []byte) (int, error) {
	logs.mu.Lock()
	defer logs.mu.Unlock()
	return logs.data.Write(data)
}

func (logs *bufferedProcessLogs) String() string {
	logs.mu.Lock()
	defer logs.mu.Unlock()
	return logs.data.String()
}

func TestStage9MacCommandsThroughGateway(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("native command integration requires macOS")
	}
	g, node, cert := newCLITestGateway(t)
	ctx, cancel := context.WithTimeout(t.Context(), 40*time.Second)
	defer cancel()
	_, session := g.openMCP(t, ctx)
	var logs bufferedProcessLogs
	previousLog := log.Writer()
	log.SetOutput(io.MultiWriter(previousLog, &logs))
	defer log.SetOutput(previousLog)
	workspace := t.TempDir()
	const outputMarker = "stage9-local-output-fixture"
	const inputMarker = "stage9-local-input-fixture"
	logFile := filepath.Join(workspace, "fixture log.txt")
	writeStage3File(t, logFile, outputMarker+"\n")
	if err := os.Symlink(t.TempDir(), filepath.Join(workspace, "outside")); err != nil {
		t.Fatal(err)
	}

	var denyNext atomic.Bool
	markers, _ := g.startTestCLI(t, ctx, node, cert, func(code string) string {
		if denyNext.Swap(false) {
			return ""
		}
		return code
	}, "MAC_MCP_WORKSPACE="+workspace)
	marker := nextCLIMarker(t, ctx, markers)
	waitForCLIPing(t, ctx, session, marker)
	call := func(tool string, args map[string]any) toolOutcome { return callDeviceTool(ctx, session, tool, args) }
	start := func(command string) processState {
		t.Helper()
		return stage3Result[processState](t, call(startProcessTool, map[string]any{"command": command, "timeout_ms": 0, "verbose_timing": true}))
	}
	readUntil := func(pid int, ready func(processOutput, string) bool) string {
		t.Helper()
		var text string
		for {
			page := stage3Result[processOutput](t, call(readProcessTool, map[string]any{"pid": pid, "timeout_ms": 500}))
			text += *page.Output
			if ready(page, text) {
				return text
			}
			if page.Status != "running" || ctx.Err() != nil {
				t.Fatal("the native command did not provide its expected output")
			}
		}
	}

	requireToolError(t, call(startProcessTool, map[string]any{"command": "rm fixture"}), "COMMAND_DENIED")
	requireToolError(t, call(startProcessTool, map[string]any{"command": "ls outside"}), "PATH_SYMLINK")
	denyNext.Store(true)
	requireToolError(t, call(startProcessTool, map[string]any{"command": "uname -s"}), "APPROVAL_DENIED")
	manages := stage3Result[processList](t, call(listProcessesTool, nil))
	if len(manages.Sessions) != 0 {
		t.Fatal("a rejected command created a session")
	}
	platform := start("uname -s")
	native := readUntil(platform.PID, func(page processOutput, _ string) bool {
		return page.Status == "exited" && page.ExitCode != nil && *page.ExitCode == 0 && !*page.HasMore
	})
	if strings.TrimSpace(native) != "Darwin" || platform.DurationMS == nil {
		t.Fatal("start_process did not run the native macOS utility")
	}

	watching := start(`tail -n 1 -f "fixture log.txt"`)
	if watching.Status != "running" {
		t.Fatal("tail did not remain active after start_process")
	}
	denyNext.Store(true)
	requireToolError(t, call(readProcessTool, map[string]any{"pid": watching.PID}), "APPROVAL_DENIED")
	first := readUntil(watching.PID, func(_ processOutput, text string) bool { return strings.Contains(text, outputMarker) })
	if strings.TrimSpace(first) != outputMarker {
		t.Fatal("approved output did not contain the scoped log fixture")
	}
	file, err := os.OpenFile(logFile, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	_, writeErr := file.WriteString("new fixture line\n")
	if closeErr := file.Close(); closeErr != nil || writeErr != nil {
		t.Fatal("could not append the log fixture")
	}
	added := readUntil(watching.PID, func(_ processOutput, text string) bool { return strings.Contains(text, "new fixture line") })
	if strings.TrimSpace(added) != "new fixture line" {
		t.Fatal("incremental output did not isolate the appended line")
	}
	stopped := stage3Result[processState](t, call(stopProcessTool, map[string]any{"pid": watching.PID}))
	if stopped.Status != "terminated" {
		t.Fatal("force_terminate did not stop the native command session")
	}

	echo := start("cat")
	denyNext.Store(true)
	requireToolError(t, call(interactProcessTool, map[string]any{"pid": echo.PID, "input": "denied-input"}), "APPROVAL_DENIED")
	stage3Result[processState](t, call(interactProcessTool, map[string]any{"pid": echo.PID, "input": inputMarker}))
	result := readUntil(echo.PID, func(_ processOutput, text string) bool { return strings.Contains(text, inputMarker) })
	if strings.TrimSpace(result) != inputMarker {
		t.Fatal("approved input was not sent as data")
	}
	stage3Result[processState](t, call(interactProcessTool, map[string]any{"pid": echo.PID, "input": "\x04", "timeout_ms": 0}))
	readUntil(echo.PID, func(page processOutput, _ string) bool { return page.Status == "exited" })

	long := start("sleep 30")
	requireToolError(t, call(interactProcessTool, map[string]any{"pid": long.PID, "input": "unexpected-input"}), "PROCESS_INPUT_CLOSED")
	select {
	case conn := <-g.agentConnections:
		_ = conn.Close()
	case <-ctx.Done():
		t.Fatal("the gateway did not record the Mac connection")
	}
	if nextCLIMarker(t, ctx, markers) != marker {
		t.Fatal("the Mac CLI did not reconnect with the same marker")
	}
	waitForCLIPing(t, ctx, session, marker)
	requireToolError(t, call(readProcessTool, map[string]any{"pid": long.PID}), "PROCESS_NOT_FOUND")
	text := logs.String()
	for _, event := range []string{"process_started", "process_output", "process_input", "process_exited", "process_terminated"} {
		if !strings.Contains(text, "agent_ws event="+event) {
			t.Fatalf("the Go gateway did not record the WSS event %s", event)
		}
	}
	if strings.Contains(text, outputMarker) || strings.Contains(text, inputMarker) || strings.Contains(text, logFile) {
		t.Fatal("the WebSocket log exposed terminal data or a local path")
	}
}
