package main

import (
	"context"
	"crypto/sha256"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestStage9TaskRecoveryAcrossReconnectAndCLIRestart(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("native command integration requires macOS")
	}
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 is required for this recovery fixture")
	}
	g, node, cert := newCLITestGateway(t)
	ctx, cancel := context.WithTimeout(t.Context(), 50*time.Second)
	defer cancel()
	workspace, home := t.TempDir(), t.TempDir()
	settings := []string{"HOME=" + home, "MAC_MCP_WORKSPACE=" + workspace}
	writeStage3File(t, filepath.Join(workspace, "recovery.py"), `import sys
import time
from pathlib import Path

def wait_for(path):
    deadline = time.monotonic() + 55
    while not Path(path).exists():
        if time.monotonic() > deadline:
            sys.exit(1)
        time.sleep(0.02)

def emit(stage):
    print("stdout-" + stage, flush=True)
    print("stderr-" + stage, file=sys.stderr, flush=True)

emit("before")
wait_for("during.ready")
emit("during")
wait_for("finish.ready")
emit("finish")
sys.exit(7)
`)
	_, session := g.openMCP(t, ctx)
	markers, stop := g.startCLI(t, ctx, node, cert, settings...)
	marker := nextCLIMarker(t, ctx, markers)
	waitForCLIPing(t, ctx, session, marker)
	call := func(tool string, args map[string]any) toolOutcome { return callDeviceTool(ctx, session, tool, args) }
	started := stage3Result[processOutput](t, call(startProcessTool, map[string]any{
		"command": "python3 -u recovery.py", "timeout_ms": 0,
	}))
	if started.PID <= 0 || started.TaskID == "" || started.StartedAt == nil || started.Status != "running" {
		t.Fatalf("task failed to start: %+v", started.processState)
	}
	key := fmt.Sprintf("%x", sha256.Sum256([]byte(g.agentURL())))[:24]
	directory := filepath.Join(home, ".config", "personal-mac-mcp", "tasks", key, started.TaskID)
	writeFlag := func(name string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(workspace, name+".ready"), nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() {
		for _, flag := range []string{"during", "finish"} {
			_ = os.WriteFile(filepath.Join(workspace, flag+".ready"), nil, 0600)
		}
		// Allow a detached fixture to finish writing before TempDir removes its files.
		for stopAt := time.Now().Add(time.Second); time.Now().Before(stopAt); time.Sleep(20 * time.Millisecond) {
			data, _ := os.ReadFile(filepath.Join(directory, "state.json"))
			if strings.Contains(string(data), `"status":"exited"`) {
				break
			}
		}
	})
	waitForFile := func(name, target string, perm os.FileMode) {
		t.Helper()
		path := filepath.Join(directory, name)
		for stopAt := time.Now().Add(3 * time.Second); time.Now().Before(stopAt); time.Sleep(25 * time.Millisecond) {
			data, err := os.ReadFile(path)
			if err != nil || !strings.Contains(string(data), target) {
				continue
			}
			info, err := os.Stat(path)
			if err != nil || info.Mode().Perm() != perm {
				t.Fatalf("unexpected permissions for %s: %v (%v)", name, info, err)
			}
			return
		}
		t.Fatalf("%s did not record %q", name, target)
	}
	active := func() processState {
		t.Helper()
		listed := stage3Result[processList](t, call(listSessionsTool, nil))
		index := slices.IndexFunc(listed.Sessions, func(state processState) bool { return state.TaskID == started.TaskID })
		if index < 0 {
			t.Fatal("list_sessions lost the task")
		}
		recovered := listed.Sessions[index]
		if recovered.PID != started.PID || !started.StartedAt.Equal(*recovered.StartedAt) {
			t.Fatalf("task identity changed: %+v", recovered)
		}
		return recovered
	}
	read := func(cursor *int64) processOutput {
		t.Helper()
		args := map[string]any{"task_id": started.TaskID, "timeout_ms": 1000}
		if cursor != nil {
			args["cursor"] = *cursor
		}
		return stage3Result[processOutput](t, call(readProcessTool, args))
	}
	waitForFile("stdout.log", "stdout-before", 0600)
	waitForFile("stderr.log", "stderr-before", 0600)
	zero := int64(0)
	before := read(&zero)
	if !strings.Contains(*before.Output, "stdout-before") || !strings.Contains(*before.Output, "stderr-before") {
		t.Fatalf("initial page lost output: %q", *before.Output)
	}
	if initial := read(nil); *initial.NextCursor != *before.NextCursor {
		t.Fatal("incremental read did not persist a cursor")
	}

	for attempt := 0; attempt < 4; attempt++ {
		select {
		case conn := <-g.agentConnections:
			_ = conn.Close()
		case <-ctx.Done():
			t.Fatal("the gateway did not record the Mac connection")
		}
		if nextCLIMarker(t, ctx, markers) != marker {
			t.Fatal("a socket reconnect restarted the Mac CLI")
		}
		waitForCLIPing(t, ctx, session, marker)
		if active().Status != "running" {
			t.Fatal("a socket reconnect stopped the Python task")
		}
	}
	stop()
	writeFlag("during")
	waitForFile("stdout.log", "stdout-during", 0600)
	waitForFile("stderr.log", "stderr-during", 0600)
	requireToolError(t, callMacPing(ctx, session), "DEVICE_OFFLINE")

	markers, stop = g.startCLI(t, ctx, node, cert, settings...)
	second := nextCLIMarker(t, ctx, markers)
	if second == marker {
		t.Fatal("fixture did not start a new Mac CLI process")
	}
	_, session = g.openMCP(t, ctx)
	waitForCLIPing(t, ctx, session, second)
	if active().Status != "running" {
		t.Fatal("the new Mac CLI did not find the running Python task")
	}
	for _, page := range []processOutput{read(before.NextCursor), read(nil)} {
		if *page.Cursor != *before.NextCursor || strings.Contains(*page.Output, "-before") ||
			!strings.Contains(*page.Output, "stdout-during") || !strings.Contains(*page.Output, "stderr-during") {
			t.Fatalf("resumed page did not contain exactly the new output: %q", *page.Output)
		}
	}
	stop()
	writeFlag("finish")
	waitForFile("stdout.log", "stdout-finish", 0600)
	waitForFile("stderr.log", "stderr-finish", 0600)
	waitForFile("state.json", `"exit_code":7`, 0600)

	markers, _ = g.startCLI(t, ctx, node, cert, settings...)
	waitForCLIPing(t, ctx, session, nextCLIMarker(t, ctx, markers))
	final := active()
	if final.Status != "finished" || final.ExitCode == nil || *final.ExitCode != 7 ||
		final.EndedAt == nil || final.RuntimeMS <= 0 || final.RuntimeMS != final.EndedAt.Sub(*final.StartedAt).Milliseconds() {
		t.Fatalf("unexpected final task status: %+v", final)
	}
	history := read(&zero)
	for _, stage := range []string{"before", "during", "finish"} {
		if !strings.Contains(*history.Output, "stdout-"+stage) || !strings.Contains(*history.Output, "stderr-"+stage) {
			t.Fatalf("re-reading from cursor 0 lost the %s output: %q", stage, *history.Output)
		}
	}
}
