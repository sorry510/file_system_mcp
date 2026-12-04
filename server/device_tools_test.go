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
	large := strings.Repeat(strings.Repeat("界", 256)+"\r\n", 1400) + strings.Repeat("🙂", maxTextReadBytes/3) + "末尾"
	writeStage3File(t, filepath.Join(workspace, "large.txt"), large)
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

	markers, _ := g.startCLI(t, ctx, node, cert, "MAC_MCP_WORKSPACE="+workspace)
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
	if !toolModes[readFileTool] || !toolModes[listFilesTool] {
		t.Fatalf("unexpected tool annotations: %v", toolModes)
	}

	result := stage3Result[readFileResult](t, call(readFileTool, "path", notePath))
	if result.Path != notePath || result.Content == nil || *result.Content != note {
		t.Fatalf("the note did not match its Mac fixture: %#v", result)
	}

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
	var assembled strings.Builder
	options := map[string]any{"path": "large.txt"}
	for page := 0; ; page++ {
		if page > 32 {
			t.Fatal("large file did not reach EOF")
		}
		got := stage3Result[readFileResult](t, callDeviceTool(ctx, session, readFileTool, options))
		if got.Content == nil || got.FileRevision == "" {
			t.Fatal("a large file page did not return text and a revision")
		}
		assembled.WriteString(*got.Content)
		if !got.HasMore {
			break
		}
		if got.NextCursor == nil {
			t.Fatal("a partial page did not return a cursor")
		}
		options["cursor"] = *got.NextCursor
		options["revision"] = got.FileRevision
	}
	if assembled.String() != large {
		t.Fatal("assembled large file differed from the original bytes")
	}
	requireToolError(t, callDeviceTool(ctx, session, readFileTool, map[string]any{
		"path": "large.txt", "cursor": 0, "revision": strings.Repeat("0", 64),
	}), "PATH_CHANGED")
	requireToolError(t, call(readFileTool, "path", "invalid.png"), "INVALID_IMAGE")
	binary := stage3Result[readFileResult](t, call(readFileTool, "path", "binary"))
	if binary.Format != "binary" {
		t.Fatal("read_file did not identify binary content")
	}
	dir := stage3Result[readFileResult](t, call(readFileTool, "path", "notes"))
	if dir.Format != "directory" || dir.Content == nil || !strings.Contains(*dir.Content, "notes/指南.txt") {
		t.Fatal("read_file did not return a directory listing")
	}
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
	dirPage := stage3Result[listFilesResult](t, callDeviceTool(ctx, session, listDirTool, map[string]any{"path": "many", "depth": 1}))
	if dirPage.ListNextOffset == nil || dirPage.ListRevision == "" {
		t.Fatal("truncated directory has no continuation")
	}
	dirTail := stage3Result[listFilesResult](t, callDeviceTool(ctx, session, listDirTool, map[string]any{
		"path": "many", "depth": 1, "offset": *dirPage.ListNextOffset, "revision": dirPage.ListRevision,
	}))
	if len(dirTail.Entries) == 0 || *dirTail.Truncated ||
		dirPage.Entries[len(dirPage.Entries)-1].Path >= dirTail.Entries[0].Path {
		t.Fatal("continued directory listing overlapped or missed its final page")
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
		{listFilesTool, notePath, "NOT_DIRECTORY"},
		{readFileTool, "missing", "PATH_NOT_FOUND"},
	} {
		t.Run(check.tool+" "+check.code, func(t *testing.T) {
			requireToolError(t, call(check.tool, "path", check.path), check.code)
		})
	}

	select {
	case conn := <-g.agentConnections:
		_ = conn.Close()
	case <-ctx.Done():
		t.Fatal("the gateway did not record the CLI connection")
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
