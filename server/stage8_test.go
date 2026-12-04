package main

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestStage8FileOperationsThroughGateway(t *testing.T) {
	g, node, cert := newCLITestGateway(t)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	_, session := g.openMCP(t, ctx)
	workspace := t.TempDir()
	project := filepath.Join(workspace, "project")
	if err := os.Mkdir(project, 0700); err != nil {
		t.Fatal(err)
	}
	outside := t.TempDir()
	const syntheticSecret = "PRIVATE_FIXTURE_FOR_STAGE_8"
	writeStage3File(t, filepath.Join(outside, "protected.txt"), "read-only")
	writeStage3File(t, filepath.Join(project, ".env"), syntheticSecret)
	writeStage3File(t, filepath.Join(project, "notes.txt"), "a\r\na\r\n")
	jpeg := writeDesktopJPEG(t, filepath.Join(project, "image.jpg"), 1)
	if err := os.Symlink(outside, filepath.Join(project, "escape")); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(filepath.Join(project, ".env"), filepath.Join(project, "alias.txt")); err != nil {
		t.Fatal(err)
	}
	markers, _ := g.startCLI(t, ctx, node, cert, "MAC_MCP_WORKSPACE="+workspace)
	waitForCLIPing(t, ctx, session, nextCLIMarker(t, ctx, markers))
	call := func(tool string, args map[string]any) toolOutcome { return callDeviceTool(ctx, session, tool, args) }
	assertFile := func(path, want string) {
		t.Helper()
		data, err := os.ReadFile(filepath.Join(workspace, path))
		if err != nil || string(data) != want {
			t.Fatalf("file %s has unexpected contents or cannot be read: %v", path, err)
		}
	}

	batch := map[string]any{"paths": []string{"project/notes.txt", "project/.env", "project/image.jpg", "missing", "../escape"}}
	alias := stage3Result[batchResult](t, call(readMultipleFilesTool, map[string]any{"paths": []string{"project/alias.txt"}}))
	if len(alias.Files) != 1 || alias.Files[0].Error != "PATH_HARDLINK" || alias.Files[0].Content != nil {
		t.Fatal("a credential hard link was readable")
	}
	if err := os.Remove(filepath.Join(project, "alias.txt")); err != nil {
		t.Fatal(err)
	}
	outcome := call(readMultipleFilesTool, batch)
	result := stage3Result[batchResult](t, outcome)
	if len(result.Files) != 5 || result.Files[0].Content == nil || *result.Files[0].Content != "a\r\na\r\n" ||
		result.Files[1].Content == nil || *result.Files[1].Content != syntheticSecret || result.Files[2].MIMEType != "image/jpeg" ||
		result.Files[3].Error != "PATH_NOT_FOUND" || result.Files[4].Error != "INVALID_PATH" {
		t.Fatal("the batch did not return independent results for each fixture")
	}
	foundImage := false
	for _, content := range outcome.result.Content {
		if image, ok := content.(*mcp.ImageContent); ok && image.MIMEType == "image/jpeg" && bytes.Equal(image.Data, jpeg) {
			foundImage = true
		}
	}
	if !foundImage {
		t.Fatal("batch did not return the fixture as MCP image content")
	}

	requireToolError(t, call(writeFileTool, map[string]any{"path": "../protected.txt", "content": "different"}), "INVALID_PATH")
	requireToolError(t, call(writeFileTool, map[string]any{"path": "project/escape/protected.txt", "content": "different"}), "PATH_SYMLINK")
	requireToolError(t, call(writeFileTool, map[string]any{"path": "project/file.pdf", "content": "Markdown", "mode": "append"}), "UNSUPPORTED_FILE_TYPE")
	if data, err := os.ReadFile(filepath.Join(outside, "protected.txt")); err != nil || string(data) != "read-only" {
		t.Fatalf("file outside workspace changed or cannot be read: %v", err)
	}
	assertFile("project/notes.txt", "a\r\na\r\n")
	if err := os.Chmod(filepath.Join(project, "notes.txt"), 0640); err != nil {
		t.Fatal(err)
	}
	stage3Result[writeFileResult](t, call(writeFileTool, map[string]any{"path": "project/notes.txt", "content": "new note\r\n"}))
	assertFile("project/notes.txt", "new note\r\n")
	if stat, err := os.Stat(filepath.Join(project, "notes.txt")); err != nil || stat.Mode().Perm() != 0640 {
		t.Fatal("write_file replaced the original permissions")
	}
	created := stage3Result[createDirectoryResult](t, call(createDirectoryTool, map[string]any{"path": "project/new/subdir"}))
	if created.Created == nil || !*created.Created {
		t.Fatal("create_directory did not create the requested parents")
	}
	notCreated := stage3Result[createDirectoryResult](t, call(createDirectoryTool, map[string]any{"path": "project/new/subdir"}))
	if notCreated.Created == nil || *notCreated.Created {
		t.Fatal("create_directory was not idempotent")
	}
	path := "project/new/subdir/data.txt"
	write := stage3Result[writeFileResult](t, call(writeFileTool, map[string]any{"path": path, "content": "line\r\nline\r\n"}))
	if write.Mode != "rewrite" || write.Size == nil || *write.Size != 12 {
		t.Fatal("write_file did not create the expected bytes")
	}
	stage3Result[writeFileResult](t, call(writeFileTool, map[string]any{"path": path, "content": "tail\r\n", "mode": "append"}))
	assertFile(path, "line\r\nline\r\ntail\r\n")
	edit := map[string]any{"file_path": path, "old_string": "line", "new_string": "$1"}
	requireToolError(t, call(editBlockTool, edit), "EDIT_CONFLICT")
	assertFile(path, "line\r\nline\r\ntail\r\n")
	edit["expected_replacements"] = 2
	edited := stage3Result[editBlockResult](t, call(editBlockTool, edit))
	if edited.Replacements != 2 {
		t.Fatal("edit_block did not replace the exact number of occurrences")
	}
	assertFile(path, "$1\r\n$1\r\ntail\r\n")
	destination := "project/replaced.txt"
	writeStage3File(t, filepath.Join(workspace, destination), "old destination")
	moved := stage3Result[moveFileResult](t, call(moveFileTool, map[string]any{"source": path, "destination": destination}))
	if moved.Type != "file" {
		t.Fatal("move_file did not report the moved file")
	}
	assertFile(destination, "$1\r\n$1\r\ntail\r\n")
	if _, err := os.Lstat(filepath.Join(workspace, path)); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("move_file left the source file behind")
	}
	moved = stage3Result[moveFileResult](t, call(moveFileTool, map[string]any{"source": "project/new", "destination": "project/renamed"}))
	if moved.Type != "directory" {
		t.Fatal("move_file did not report the directory rename")
	}
	if stat, err := os.Stat(filepath.Join(project, "renamed", "subdir")); err != nil || !stat.IsDir() {
		t.Fatal("move_file did not keep the moved directory tree")
	}
}

func TestStage8SearchThroughGateway(t *testing.T) {
	g, node, cert := newCLITestGateway(t)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	_, session := g.openMCP(t, ctx)
	workspace := t.TempDir()
	for name, body := range map[string]string{
		"report.txt": "before\nneedle one\nAPI_KEY=needle_private_in_text\nneedle two\n",
		"hidden.pem": "needle_private_key_file", ".env": "needle_private_env",
		"excluded.js": "needle_excluded_js", "excluded.test.txt": "needle_excluded_test",
	} {
		writeStage3File(t, filepath.Join(workspace, name), body)
	}
	markers, _ := g.startCLI(t, ctx, node, cert, "MAC_MCP_WORKSPACE="+workspace)
	marker := nextCLIMarker(t, ctx, markers)
	waitForCLIPing(t, ctx, session, marker)
	call := func(tool string, args map[string]any) toolOutcome { return callDeviceTool(ctx, session, tool, args) }
	requireToolError(t, call(startSearchTool, map[string]any{"path": ".", "pattern": "["}), "INVALID_SEARCH_PATTERN")
	start := stage3Result[searchState](t, call(startSearchTool, map[string]any{
		"path": ".", "pattern": "needle", "searchType": "content", "literalSearch": true,
		"includeHidden": true, "filePattern": "*.txt|*.pem|.env|!*.test.txt", "contextLines": 1,
	}))
	state := stage3Result[searchList](t, call(listSearchTool, nil))
	if len(state.Searches) != 1 || state.Searches[0].SessionID != start.SessionID {
		t.Fatal("list_searches did not return the active search")
	}
	var page searchPageResult
	for ctx.Err() == nil {
		page = stage3Result[searchPageResult](t, call(getSearchTool, map[string]any{"sessionId": start.SessionID, "length": 1}))
		if *page.IsComplete {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal("search did not finish")
		case <-time.After(25 * time.Millisecond):
		}
	}
	if page.Outcome != "completed" || *page.TotalMatches != 2 || len(page.Results) != 1 ||
		!*page.HasMoreResults || *page.NextOffset != 1 {
		t.Fatalf("unexpected first search page: %#v", page)
	}
	next := stage3Result[searchPageResult](t, call(getSearchTool, map[string]any{"sessionId": start.SessionID, "offset": 1}))
	results := append(page.Results, next.Results...)
	if len(results) != 3 || *next.HasMoreResults || *next.NextOffset != 3 {
		t.Fatalf("unexpected search pagination: %#v", next)
	}
	for _, hit := range results {
		if hit.File != "report.txt" || hit.Match == nil || strings.Contains(*hit.Match, "private") {
			t.Fatal("recursive search disclosed a protected file or a credential-shaped line")
		}
	}
	stop := stage3Result[searchState](t, call(stopSearchTool, map[string]any{"sessionId": start.SessionID}))
	if !*stop.IsComplete {
		t.Fatal("stop_search did not return a completed search")
	}
	files := stage3Result[searchState](t, call(startSearchTool, map[string]any{"path": ".", "pattern": "report.txt", "searchType": "files"}))
	for ctx.Err() == nil {
		got := stage3Result[searchPageResult](t, call(getSearchTool, map[string]any{"sessionId": files.SessionID, "offset": -1}))
		if *got.IsComplete {
			if len(got.Results) != 1 || got.Results[0].File != "report.txt" || got.Results[0].Type != "file" {
				t.Fatal("filename search did not return the requested tail result")
			}
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	writeStage3File(t, filepath.Join(workspace, ".gitignore"), "ignored-search.txt\n")
	writeStage3File(t, filepath.Join(workspace, "ignored-search.txt"), "ignored fixture")
	glob := stage3Result[searchState](t, call(startSearchTool, map[string]any{
		"path": ".", "pattern": "*.txt", "searchType": "files",
	}))
	for ctx.Err() == nil {
		page := stage3Result[searchPageResult](t, call(getSearchTool, map[string]any{"sessionId": glob.SessionID}))
		if *page.IsComplete {
			report := false
			for _, item := range page.Results {
				if item.File == "ignored-search.txt" {
					t.Fatal("filename glob ignored the workspace ignore rules")
				}
				report = report || item.File == "report.txt"
			}
			if !report {
				t.Fatal("filename glob did not find report.txt")
			}
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	select {
	case conn := <-g.agentConnections:
		_ = conn.Close()
	case <-ctx.Done():
		t.Fatal("the gateway did not record the Mac connection")
	}
	if nextCLIMarker(t, ctx, markers) != marker {
		t.Fatal("the same CLI did not reconnect")
	}
	waitForCLIPing(t, ctx, session, marker)
	requireToolError(t, call(getSearchTool, map[string]any{"sessionId": start.SessionID}), "SEARCH_NOT_FOUND")
}
