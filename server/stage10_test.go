package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestStage10WorkspaceUIThroughGateway(t *testing.T) {
	g, node, cert := newCLITestGateway(t)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	_, session := g.openMCP(t, ctx)
	listed, err := session.ListTools(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	tools := make(map[string]*mcp.Tool)
	for _, tool := range listed.Tools {
		tools[tool.Name] = tool
	}
	for _, name := range []string{readFileTool, listDirTool} {
		if tool := tools[name]; tool == nil || tool.Meta["openai/outputTemplate"] != workspaceUIURI ||
			!reflect.DeepEqual(tool.Meta["ui"], map[string]any{"resourceUri": workspaceUIURI}) {
			t.Fatalf("%s does not reference the workspace UI", name)
		}
	}
	for _, name := range []string{workspaceDirectoryTool, workspacePreviewTool, workspaceSaveTool} {
		if tool := tools[name]; tool == nil || !reflect.DeepEqual(tool.Meta["ui"], map[string]any{"visibility": []any{"app"}}) {
			t.Fatalf("%s is missing app-only visibility", name)
		}
	}
	resource, err := session.ReadResource(ctx, &mcp.ReadResourceParams{URI: workspaceUIURI})
	if err != nil {
		t.Fatal(err)
	}
	if len(resource.Contents) != 1 || resource.Contents[0].MIMEType != workspaceUIMIME ||
		!strings.Contains(resource.Contents[0].Text, "ui/initialize") || strings.Contains(resource.Contents[0].Text, "/* workspace-app */") {
		t.Fatal("the gateway did not return the embedded MCP Apps panel")
	}

	workspace := t.TempDir()
	const initial = "# 原始文档\r\n\r\n正文\r\n"
	const syntheticSecret = "SYNTHETIC_STAGE_10_CREDENTIAL"
	writeStage3File(t, filepath.Join(workspace, "notes.md"), initial)
	writeStage3File(t, filepath.Join(workspace, ".env"), syntheticSecret)
	fullText := strings.Repeat("a", maxContentBytes-1) + "中文\n"
	writeStage3File(t, filepath.Join(workspace, "long.txt"), fullText)
	jpeg := writeDesktopJPEG(t, filepath.Join(workspace, "sample.jpg"), 1)
	webp, err := base64.StdEncoding.DecodeString("UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAUAmJaQAA3AA/v02aAA=")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workspace, "sample.webp"), webp, 0600); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(workspace, "entries")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < maxListEntries+2; i++ {
		writeStage3File(t, filepath.Join(dir, fmt.Sprintf("item-%02d", i)), "")
	}
	var denyNext atomic.Bool
	markers, _ := g.startTestCLI(t, ctx, node, cert, func(code string) string {
		if denyNext.Swap(false) {
			return ""
		}
		return code
	}, "MAC_MCP_WORKSPACE="+workspace)
	waitForCLIPing(t, ctx, session, nextCLIMarker(t, ctx, markers))
	call := func(tool string, args map[string]any) toolOutcome { return callDeviceTool(ctx, session, tool, args) }

	list := stage3Result[listFilesResult](t, call(listDirTool, map[string]any{"path": ".", "depth": 1}))
	if len(list.Entries) != 6 {
		t.Fatalf("expected the top-level entries, got %d", len(list.Entries))
	}
	partial := call(readFileTool, map[string]any{"path": "notes.md", "length": 1})
	if result := stage3Result[readFileResult](t, partial); result.Content == nil ||
		*result.Content != "# 原始文档\r\n" || partial.result.Meta["workspace_partial"] != true {
		t.Fatal("the widget cannot identify a partial read")
	}
	folder := map[string]any{"path": "entries"}
	page := workspaceUIResult[workspaceDirectoryPage](t, call(workspaceDirectoryTool, folder))
	if page.NextOffset == nil || *page.NextOffset != maxListEntries || len(page.Entries) != maxListEntries ||
		page.Entries[0].Path != "entries/item-00" {
		t.Fatal("the first directory page did not contain the expected entries")
	}
	folder["offset"], folder["revision"] = *page.NextOffset, page.Revision
	next := workspaceUIResult[workspaceDirectoryPage](t, call(workspaceDirectoryTool, folder))
	if next.NextOffset != nil || len(next.Entries) != 2 || next.Entries[0].Path != fmt.Sprintf("entries/item-%02d", maxListEntries) {
		t.Fatal("the second directory page repeated or skipped entries")
	}
	writeStage3File(t, filepath.Join(dir, "new-entry"), "")
	requireToolError(t, call(workspaceDirectoryTool, folder), "PATH_CHANGED")

	long := workspaceUIResult[workspacePreview](t, call(workspacePreviewTool, map[string]any{"path": "long.txt"}))
	if long.Content == nil || len(*long.Content) != maxContentBytes-1 || long.Editable {
		t.Fatal("the widget preview split a UTF-8 code point or exposed editing for a partial file")
	}
	tail := workspaceUIResult[workspacePreview](t, call(workspacePreviewTool, map[string]any{
		"path": "long.txt", "offset": len(*long.Content), "revision": long.Revision,
	}))
	if tail.Content == nil || *long.Content+*tail.Content != fullText {
		t.Fatal("paging did not preserve the original text")
	}
	for _, sample := range []struct {
		path, mime string
		data       []byte
	}{
		{"sample.jpg", "image/jpeg", jpeg},
		{"sample.webp", "image/webp", webp},
	} {
		image := workspaceUIResult[workspacePreview](t, call(workspacePreviewTool, map[string]any{"path": sample.path}))
		if image.MIMEType != sample.mime || !reflect.DeepEqual(image.Image, sample.data) {
			t.Fatalf("the widget did not receive %s", sample.path)
		}
	}
	denyNext.Store(true)
	sensitive := map[string]any{"path": ".env"}
	requireToolError(t, call(workspacePreviewTool, sensitive), "APPROVAL_DENIED")
	secret := workspaceUIResult[workspacePreview](t, call(workspacePreviewTool, sensitive))
	if secret.Content == nil || *secret.Content != syntheticSecret || secret.Editable {
		t.Fatal("the approved sensitive file was not confined to a read-only preview")
	}

	file := workspaceUIResult[workspacePreview](t, call(workspacePreviewTool, map[string]any{"path": "notes.md"}))
	if !file.Editable || file.Content == nil || *file.Content != initial {
		t.Fatal("the complete Markdown file could not be edited")
	}
	const edited = "# 已修改\r\n"
	save := map[string]any{"path": "notes.md", "revision": file.Revision, "content": edited}
	assertMarkdown := func(expected string) {
		t.Helper()
		if data, err := os.ReadFile(filepath.Join(workspace, "notes.md")); err != nil || string(data) != expected {
			t.Fatalf("the Markdown file does not match, read error %v", err)
		}
	}
	denyNext.Store(true)
	requireToolError(t, call(workspaceSaveTool, save), "APPROVAL_DENIED")
	assertMarkdown(initial)
	saved := workspaceUIResult[workspaceSaveResult](t, call(workspaceSaveTool, save))
	if saved.Revision == file.Revision || saved.Size == nil || *saved.Size != len(edited) {
		t.Fatal("saving did not return the new revision")
	}
	assertMarkdown(edited)
	writeStage3File(t, filepath.Join(workspace, "notes.md"), "# Mac 上的并发修改\n")
	save["revision"] = saved.Revision
	requireToolError(t, call(workspaceSaveTool, save), "EDIT_CONFLICT")
	assertMarkdown("# Mac 上的并发修改\n")
}

func workspaceUIResult[Result any](t *testing.T, outcome toolOutcome) Result {
	t.Helper()
	var result Result
	if outcome.err != nil || outcome.result == nil || outcome.result.IsError {
		t.Fatalf("workspace UI tool failed: %#v %v", outcome.result, outcome.err)
	}
	if outcome.result.StructuredContent != nil || len(outcome.result.Content) != 1 {
		t.Fatal("workspace UI data was made available to the model")
	}
	text, ok := outcome.result.Content[0].(*mcp.TextContent)
	if !ok || (text.Text != "Directory loaded." && text.Text != "File preview loaded." && text.Text != "Markdown saved.") {
		t.Fatalf("unexpected model-visible result: %#v", text)
	}
	meta, ok := outcome.result.Meta["workspace"]
	if !ok {
		t.Fatal("tool output is missing UI-only data")
	}
	data, err := json.Marshal(meta)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &result); err != nil {
		t.Fatal(err)
	}
	return result
}
