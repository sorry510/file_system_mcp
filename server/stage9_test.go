package main

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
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
	writeStage3File(t, filepath.Join(workspace, "python sample.py"),
		"import sys\nassert not any(stream.isatty() for stream in (sys.stdin, sys.stdout, sys.stderr))\nprint(21 * 2)\n")

	// The CLI starts with stdin closed to input and stdout/stderr piped, without a pseudo-terminal.
	markers, _ := g.startCLI(t, ctx, node, cert, "HOME="+t.TempDir(), "MAC_MCP_WORKSPACE="+workspace)
	marker := nextCLIMarker(t, ctx, markers)
	waitForCLIPing(t, ctx, session, marker)
	call := func(tool string, args map[string]any) toolOutcome { return callDeviceTool(ctx, session, tool, args) }
	start := func(command string, timeout int) processOutput {
		t.Helper()
		return stage3Result[processOutput](t, call(startProcessTool, map[string]any{"command": command, "timeout_ms": timeout, "verbose_timing": true}))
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
			if (page.Status != "running" && page.Status != "waiting_for_input") || ctx.Err() != nil {
				t.Fatal("the native command did not provide its expected output")
			}
		}
	}

	requireToolError(t, call(startProcessTool, map[string]any{"command": "rm fixture"}), "COMMAND_DENIED")
	requireToolError(t, call(startProcessTool, map[string]any{"command": "printf ok | /bin/rm fixture", "shell": "bash"}), "COMMAND_DENIED")
	manages := stage3Result[processList](t, call(listSessionsTool, nil))
	if len(manages.Sessions) != 0 {
		t.Fatal("a rejected command created a session")
	}
	platform := start("uname -s", 1000)
	if strings.TrimSpace(*platform.Output) != "Darwin" || platform.DurationMS == nil || platform.Status != "finished" {
		t.Fatal("start_process did not run the native macOS utility")
	}
	if _, err := exec.LookPath("python3"); err == nil {
		pipeline := stage3Result[processOutput](t, call(startProcessTool, map[string]any{
			"command":    `python3 "python sample.py" | tr -d '\n' > result.txt && cat result.txt`,
			"timeout_ms": 60_000, "shell": "/bin/bash",
		}))
		if *pipeline.Output != "42" || pipeline.Status != "finished" || pipeline.Shell != "/bin/bash" {
			t.Fatal("Python script, pipeline and redirection did not use the selected Mac shell")
		}
		if data, err := os.ReadFile(filepath.Join(workspace, "result.txt")); err != nil || string(data) != "42" {
			t.Fatal("the shell did not use the configured working directory")
		}
		repl := start("python3 -i -q", 3000)
		if repl.Status != "waiting_for_input" || !strings.Contains(*repl.Output, ">>> ") {
			t.Fatal("the Python REPL prompt was not detected")
		}
		replied := stage3Result[processOutput](t, call(interactProcessTool, map[string]any{
			"pid": repl.PID, "input": "print(40 + 2)", "wait_for_prompt": true,
		}))
		if replied.Status != "waiting_for_input" || !strings.Contains(*replied.Output, "42\n") {
			t.Fatal("the Python REPL did not return the new answer and prompt")
		}
		stage3Result[processState](t, call(stopProcessTool, map[string]any{"pid": repl.PID}))
	} else {
		t.Log("python3 unavailable; testing the remaining shell features")
	}
	environment := start(`test -z "${MAC_MCP_DEVICE_KEY+x}" && printf 'no-device-credential'`, 1000)
	if *environment.Output != "no-device-credential" || environment.ExitCode == nil || *environment.ExitCode != 0 {
		t.Fatal("the command inherited the device credential")
	}

	watching := start(`tail -n 1 -f "fixture log.txt"`, 0)
	if watching.Status != "running" {
		t.Fatal("tail did not remain active after start_process")
	}
	first := readUntil(watching.PID, func(_ processOutput, text string) bool { return strings.Contains(text, outputMarker) })
	if strings.TrimSpace(first) != outputMarker {
		t.Fatal("output did not contain the scoped log fixture")
	}
	file, err := os.OpenFile(logFile, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	_, writeErr := file.WriteString("new fixture line\n")
	if closeErr := file.Close(); closeErr != nil || writeErr != nil {
		t.Fatal("could not append the log fixture")
	}
	progress := fmt.Sprintf("pid=%d task_id=%s status=running output_bytes=%d", watching.PID, watching.TaskID,
		len(outputMarker)+1+len("new fixture line\n"))
	for until := time.Now().Add(3 * time.Second); !strings.Contains(logs.String(), progress); time.Sleep(25 * time.Millisecond) {
		if time.Now().After(until) {
			t.Fatal("the running task did not report progress over WSS before an output read")
		}
	}
	added := readUntil(watching.PID, func(_ processOutput, text string) bool { return strings.Contains(text, "new fixture line") })
	if strings.TrimSpace(added) != "new fixture line" {
		t.Fatal("incremental output did not isolate the appended line")
	}
	stopped := stage3Result[processState](t, call(stopProcessTool, map[string]any{"pid": watching.PID}))
	if stopped.Status != "terminated" {
		t.Fatal("force_terminate did not stop the native command session")
	}

	echo := start("cat", 0)
	interaction := stage3Result[processOutput](t, call(interactProcessTool, map[string]any{"pid": echo.PID, "input": inputMarker}))
	if strings.TrimSpace(*interaction.Output) != inputMarker {
		t.Fatal("interact_with_process did not return the reply to its input")
	}
	result := readUntil(echo.PID, func(_ processOutput, text string) bool { return strings.Contains(text, inputMarker) })
	if strings.TrimSpace(result) != inputMarker {
		t.Fatal("input was not sent as data")
	}
	stage3Result[processOutput](t, call(interactProcessTool, map[string]any{"pid": echo.PID, "input": "\x04", "timeout_ms": 0}))
	readUntil(echo.PID, func(page processOutput, _ string) bool { return page.Status == "finished" })

	virtual := start("node:local", 1000)
	if virtual.PID >= 0 || virtual.Status != "waiting_for_input" {
		t.Fatal("node:local did not open a virtual session")
	}
	for _, script := range []string{"globalThis.sample = 5; console.log(sample)", "console.log(typeof sample)"} {
		replied := stage3Result[processOutput](t, call(interactProcessTool, map[string]any{"pid": virtual.PID, "input": script, "timeout_ms": 2000}))
		expected := "5"
		if strings.Contains(script, "typeof") {
			expected = "undefined"
		}
		if strings.TrimSpace(*replied.Output) != expected || replied.Status != "waiting_for_input" {
			t.Fatal("node:local did not execute each script in a fresh process")
		}
	}
	stage3Result[processState](t, call(stopProcessTool, map[string]any{"pid": virtual.PID}))

	long := start("sleep 30", 0)
	processes := stage3Result[macProcessList](t, call(listMacProcessesTool, nil))
	found := false
	for _, process := range processes.Processes {
		found = found || process.PID == long.PID
	}
	if !found {
		t.Fatal("list_processes did not contain the operating system PID returned by start_process")
	}
	requireToolError(t, call(killProcessTool, map[string]any{"pid": 1}), "COMMAND_DENIED")
	if os.Getuid() != 0 {
		target := exec.CommandContext(ctx, "/bin/sleep", "30")
		if err := target.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = target.Process.Kill() })
		ended := make(chan error, 1)
		go func() { ended <- target.Wait() }()
		killed := stage3Result[processID](t, call(killProcessTool, map[string]any{"pid": target.Process.Pid}))
		if killed.PID != target.Process.Pid {
			t.Fatal("kill_process returned a different PID")
		}
		select {
		case <-ended:
		case <-ctx.Done():
			t.Fatal("the independently started fixture did not exit")
		}
	}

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
	recovered := stage3Result[processOutput](t, call(readProcessTool, map[string]any{"pid": long.PID, "timeout_ms": 0}))
	if recovered.TaskID != long.TaskID || recovered.PID != long.PID || recovered.Status != "running" {
		t.Fatal("disconnect lost the native process or its task identity")
	}
	stage3Result[processState](t, call(stopProcessTool, map[string]any{"task_id": long.TaskID}))
	check := exec.CommandContext(ctx, "/bin/ps", "-p", strconv.Itoa(long.PID), "-o", "pid=")
	if data, _ := check.Output(); strings.TrimSpace(string(data)) != "" {
		t.Fatal("force_terminate did not terminate the resumed process group")
	}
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
