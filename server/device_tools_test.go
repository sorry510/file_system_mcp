package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const taskFixture = `
const { appendFileSync, readFileSync } = require('node:fs');
switch (readFileSync('mode', 'utf8')) {
  case 'check':
    process.stdout.write('workspace check\n');
    process.stderr.write('test diagnostic\n');
    process.stdout.write(process.env.MAC_MCP_DEVICE_KEY ? 'credential leaked\n' : 'credential omitted\n');
    process.exitCode = 7;
    break;
  case 'large':
    process.stdout.write('x'.repeat(9000));
    break;
  case 'timeout':
    setTimeout(() => {}, 5000);
    break;
  case 'once':
    appendFileSync('calls', 'started\n');
    setTimeout(() => {}, 5000);
    break;
}
`

func TestStage3ThroughGateway(t *testing.T) {
	g, node, cert := newCLITestGateway(t)
	ctx, cancel := context.WithTimeout(t.Context(), 25*time.Second)
	defer cancel()
	_, session := g.openMCP(t, ctx)

	root := t.TempDir()
	workspace := filepath.Join(root, "workspace")
	for _, directory := range []string{"notes/deeper", "empty", "many"} {
		if err := os.MkdirAll(filepath.Join(workspace, directory), 0700); err != nil {
			t.Fatal(err)
		}
	}
	const notePath, note = "notes/指南.txt", "本机文件\nStage 3\n"
	writeStage3File(t, filepath.Join(workspace, notePath), note)
	writeStage3File(t, filepath.Join(workspace, "notes", "deeper", "entry.txt"), "entry")
	writeStage3File(t, filepath.Join(workspace, "paged.txt"), strings.Repeat("正文\r\n", 1200)+"首\r\n末尾")
	writeStage3File(t, filepath.Join(workspace, "large.txt"), strings.Repeat("x", maxContentBytes+1))
	writeStage3File(t, filepath.Join(workspace, "binary"), "\xff")
	jpegFile := writeDesktopJPEG(t, filepath.Join(workspace, "preview.jpg"), 1)
	var pngFile bytes.Buffer
	if err := png.Encode(&pngFile, image.NewRGBA(image.Rect(0, 0, 1, 1))); err != nil {
		t.Fatal(err)
	}
	writeStage3File(t, filepath.Join(workspace, "preview.png"), pngFile.String())
	writeStage3File(t, filepath.Join(workspace, "invalid.png"), "text pretending to be an image")
	outside := filepath.Join(root, "outside.txt")
	writeStage3File(t, outside, "outside the workspace")
	if err := os.Symlink(outside, filepath.Join(workspace, "link")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(root, filepath.Join(workspace, "folder-link")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(root, filepath.Join(workspace, "notes", "outside-link")); err != nil {
		t.Fatal(err)
	}
	for i := 0; i <= maxListEntries; i++ {
		writeStage3File(t, filepath.Join(workspace, "many", fmt.Sprintf("%03d.txt", i)), "")
	}

	taskPath := filepath.Join(root, "task.json")
	taskJSON, err := json.Marshal(map[string]any{
		"name": "check", "executable": node, "args": []string{"-e", taskFixture},
		"cwd": root, "timeout_ms": 1500,
	})
	if err != nil {
		t.Fatal(err)
	}
	writeStage3File(t, taskPath, string(taskJSON))
	var usedCode string
	approvalCount := 0
	markers, _ := g.startTestCLI(t, ctx, node, cert, func(code string) string {
		approvalCount++
		switch approvalCount {
		case 1:
			return ""
		case 2:
			usedCode = code
			return code
		case 3:
			return usedCode
		default:
			return code
		}
	}, "MAC_MCP_WORKSPACE="+workspace, "MAC_MCP_TASK_FILE="+taskPath)
	marker := nextCLIMarker(t, ctx, markers)
	waitForCLIPing(t, ctx, session, marker)
	call := func(tool, key, value string) toolOutcome {
		return callDeviceTool(ctx, session, tool, map[string]any{key: value})
	}

	tools, err := session.ListTools(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	toolModes := make(map[string]bool)
	for _, tool := range tools.Tools {
		if tool.Annotations != nil {
			toolModes[tool.Name] = tool.Annotations.ReadOnlyHint
		}
	}
	if taskReadOnly, exists := toolModes[runTaskTool]; !exists || taskReadOnly ||
		!toolModes[readFileTool] || !toolModes[listFilesTool] {
		t.Fatalf("unexpected tool annotations: %v", toolModes)
	}

	requireToolError(t, call(readFileTool, "path", notePath), "APPROVAL_DENIED")
	result := stage3Result[readFileResult](t, call(readFileTool, "path", notePath))
	if result.Path != notePath || result.Content == nil || *result.Content != note {
		t.Fatalf("the note did not match its Mac fixture: %#v", result)
	}
	requireToolError(t, call(readFileTool, "path", notePath), "APPROVAL_DENIED")

	for _, page := range []struct {
		offset, length int
		want           string
	}{
		{1199, 1, "正文\r\n"},
		{-2, 1, "首\r\n末尾"},
		{1202, 2, ""},
	} {
		got := stage3Result[readFileResult](t, callDeviceTool(ctx, session, readFileTool, map[string]any{
			"path": "paged.txt", "offset": page.offset, "length": page.length,
		}))
		if got.Content == nil || *got.Content != page.want {
			t.Fatalf("text page offset=%d length=%d did not match", page.offset, page.length)
		}
	}
	for _, fixture := range []struct {
		path, mimeType string
		data           []byte
	}{
		{"preview.jpg", "image/jpeg", jpegFile},
		{"preview.png", "image/png", pngFile.Bytes()},
	} {
		outcome := call(readFileTool, "path", fixture.path)
		file := stage3Result[readFileResult](t, outcome)
		if len(outcome.result.Content) != 1 || file.Content != nil || file.MIMEType != fixture.mimeType {
			t.Fatalf("unexpected MCP image preview for %s", fixture.path)
		}
		preview, ok := outcome.result.Content[0].(*mcp.ImageContent)
		if !ok || preview.MIMEType != fixture.mimeType || !bytes.Equal(preview.Data, fixture.data) {
			t.Fatalf("MCP image preview did not match %s", fixture.path)
		}
	}
	requireToolError(t, call(readFileTool, "path", "invalid.png"), "INVALID_DEVICE_RESULT")
	info := stage3Result[fileInfoResult](t, call(fileInfoTool, "path", notePath))
	if info.Path != notePath || info.Type != "file" || info.Size == nil || *info.Size != int64(len(note)) {
		t.Fatalf("unexpected file metadata: %#v", info)
	}
	recursive := stage3Result[listFilesResult](t, call(listDirTool, "path", "notes"))
	entries := map[string]string{}
	for _, entry := range recursive.Entries {
		entries[entry.Path] = entry.Type
	}
	if entries["notes/deeper/entry.txt"] != "file" || entries["notes/outside-link"] != "symlink" ||
		len(entries) != 4 || recursive.Truncated == nil || *recursive.Truncated {
		t.Fatalf("unexpected bounded directory tree: %#v", recursive)
	}

	listing := stage3Result[listFilesResult](t, call(listFilesTool, "path", "."))
	kinds := make(map[string]string)
	for _, entry := range listing.Entries {
		kinds[entry.Path] = entry.Type
	}
	if listing.Path != "." || kinds["notes"] != "directory" || kinds["link"] != "symlink" ||
		kinds[notePath] != "" || listing.Truncated == nil || *listing.Truncated {
		t.Fatalf("unexpected workspace listing: %#v", listing)
	}
	empty := stage3Result[listFilesResult](t, call(listFilesTool, "path", "empty"))
	if empty.Entries == nil || len(empty.Entries) != 0 {
		t.Fatalf("expected an empty JSON array, got %#v", empty.Entries)
	}
	many := stage3Result[listFilesResult](t, call(listFilesTool, "path", "many"))
	if len(many.Entries) != maxListEntries || many.Truncated == nil || !*many.Truncated {
		t.Fatalf("the directory entry limit was not applied: %d entries", len(many.Entries))
	}
	for _, check := range []struct {
		tool string
		path string
		code string
	}{
		{readFileTool, "../outside.txt", "INVALID_PATH"},
		{readFileTool, outside, "INVALID_PATH"},
		{readFileTool, "link", "PATH_SYMLINK"},
		{readFileTool, "folder-link/outside.txt", "PATH_SYMLINK"},
		{listFilesTool, "folder-link", "PATH_SYMLINK"},
		{readFileTool, "notes", "NOT_REGULAR_FILE"},
		{listFilesTool, notePath, "NOT_DIRECTORY"},
		{readFileTool, "missing", "PATH_NOT_FOUND"},
		{readFileTool, "large.txt", "FILE_TOO_LARGE"},
		{readFileTool, "binary", "INVALID_UTF8"},
	} {
		t.Run(check.tool+" "+check.code, func(t *testing.T) {
			requireToolError(t, call(check.tool, "path", check.path), check.code)
		})
	}

	mode := filepath.Join(root, "mode")
	writeStage3File(t, mode, "check")
	requireToolError(t, call(runTaskTool, "name", "unconfigured-task"), "TASK_NOT_FOUND")
	extra := callDeviceTool(ctx, session, runTaskTool, map[string]any{"name": "check", "args": []string{"extra"}})
	if extra.err == nil && (extra.result == nil || !extra.result.IsError) {
		t.Fatal("run_task accepted an argument other than its preset name")
	}
	completed := stage3Result[runTaskResult](t, call(runTaskTool, "name", "check"))
	if string(completed.ExitCode) != "7" || completed.TimedOut == nil || *completed.TimedOut ||
		completed.Truncated == nil || *completed.Truncated || completed.Output == nil ||
		!strings.Contains(*completed.Output, "workspace check") ||
		!strings.Contains(*completed.Output, "test diagnostic") ||
		!strings.Contains(*completed.Output, "credential omitted") {
		t.Fatalf("unexpected completed task result: %#v", completed)
	}
	writeStage3File(t, mode, "large")
	truncated := stage3Result[runTaskResult](t, call(runTaskTool, "name", "check"))
	if string(truncated.ExitCode) != "0" || truncated.Output == nil || len(*truncated.Output) != maxContentBytes ||
		truncated.Truncated == nil || !*truncated.Truncated || truncated.TimedOut == nil || *truncated.TimedOut {
		t.Fatal("task output did not stop at the output limit")
	}
	writeStage3File(t, mode, "timeout")
	timedOut := stage3Result[runTaskResult](t, call(runTaskTool, "name", "check"))
	if string(timedOut.ExitCode) != "null" || timedOut.TimedOut == nil || !*timedOut.TimedOut ||
		timedOut.Truncated == nil || *timedOut.Truncated {
		t.Fatalf("unexpected timed-out task result: %#v", timedOut)
	}

	writeStage3File(t, mode, "once")
	outcome := make(chan toolOutcome, 1)
	go func() { outcome <- call(runTaskTool, "name", "check") }()
	calls := filepath.Join(root, "calls")
	waitForTaskFixture(t, ctx, calls)
	select {
	case conn := <-g.agentConnections:
		_ = conn.Close()
	case <-ctx.Done():
		t.Fatal("the gateway did not record the CLI connection")
	}
	select {
	case got := <-outcome:
		requireToolError(t, got, "OUTCOME_UNKNOWN")
	case <-ctx.Done():
		t.Fatal("the task call did not finish after disconnection")
	}
	if nextCLIMarker(t, ctx, markers) != marker {
		t.Fatal("the Mac CLI did not reconnect with the same marker")
	}
	for {
		got := call(readFileTool, "path", notePath)
		if !got.hasError("DEVICE_OFFLINE") && !got.hasError("DEVICE_BUSY") {
			reconnected := stage3Result[readFileResult](t, got)
			if reconnected.Content == nil || *reconnected.Content != note {
				t.Fatal("the new read after reconnection was incorrect")
			}
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal("the reconnected device did not accept a new read")
		case <-time.After(25 * time.Millisecond):
		}
	}
	if invocations, err := os.ReadFile(calls); err != nil || string(invocations) != "started\n" {
		t.Fatalf("the task completed %q invocations after reconnection (read error %v)", invocations, err)
	}
}

func stage3Result[Result any](t *testing.T, outcome toolOutcome) Result {
	t.Helper()
	if outcome.err != nil || outcome.result == nil || outcome.result.IsError {
		t.Fatalf("device tool failed: result %#v, error %v", outcome.result, outcome.err)
	}
	data, err := json.Marshal(outcome.result.StructuredContent)
	if err != nil {
		t.Fatal(err)
	}
	var result Result
	if err := json.Unmarshal(data, &result); err != nil {
		t.Fatal(err)
	}
	return result
}

func writeStage3File(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
}

func waitForTaskFixture(t *testing.T, ctx context.Context, path string) {
	t.Helper()
	ticker := time.NewTicker(15 * time.Millisecond)
	defer ticker.Stop()
	for {
		if data, err := os.ReadFile(path); err == nil && len(data) > 0 {
			return
		}
		select {
		case <-ctx.Done():
			t.Fatal("the Mac task did not reach the fixture")
		case <-ticker.C:
		}
	}
}
