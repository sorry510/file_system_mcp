package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestFileFormatsThroughGateway(t *testing.T) {
	g, node, cert := newCLITestGateway(t)
	ctx, cancel := context.WithTimeout(t.Context(), 50*time.Second)
	defer cancel()
	_, session := g.openMCP(t, ctx)
	root := t.TempDir()
	markers, _ := g.startCLI(t, ctx, node, cert, "MAC_MCP_WORKSPACE="+root)
	waitForCLIPing(t, ctx, session, nextCLIMarker(t, ctx, markers))
	call := func(tool string, args map[string]any) toolOutcome {
		t.Helper()
		return callDeviceTool(ctx, session, tool, args)
	}
	read := func(args map[string]any) readFileResult {
		t.Helper()
		return stage3Result[readFileResult](t, call(readFileTool, args))
	}

	t.Run("spreadsheet", func(t *testing.T) {
		const path = "sales.xlsx"
		stage3Result[writeFileResult](t, call(writeFileTool, map[string]any{
			"path": path, "content": `{"売上表":[["item",1],["豆",2],["米",3]]}`,
		}))
		first := read(map[string]any{"path": path, "range": "'売上表'!A1:B3", "length": 1})
		if first.Format != "excel" || first.Unit != "rows" || !first.HasMore ||
			first.NextOffset == nil || *first.NextOffset != 1 || first.Content == nil || !strings.Contains(*first.Content, `[["item",1]]`) {
			t.Fatalf("first Excel page is incorrect: %#v", first)
		}
		next := read(map[string]any{
			"path": path, "range": "'売上表'!A1:B3", "offset": *first.NextOffset, "revision": first.FileRevision,
		})
		if next.HasMore || next.Content == nil || !strings.Contains(*next.Content, `[["豆",2],["米",3]]`) {
			t.Fatalf("the Excel continuation is incorrect: %#v", next)
		}
		stage3Result[editBlockResult](t, call(editBlockTool, map[string]any{
			"file_path": path, "range": "売上表!B2:B2", "content": [][]int{{20}},
		}))
		requireToolError(t, call(editBlockTool, map[string]any{
			"file_path": path, "range": "売上表!B2:B2", "content": [][]int{{100, 200}},
		}), "INVALID_ARGUMENTS")
		stage3Result[writeFileResult](t, call(writeFileTool, map[string]any{
			"path": path, "mode": "append", "content": `{"売上表":[["麦",4]]}`,
		}))
		worksheet := read(map[string]any{"path": path, "sheet": "売上表", "range": "A1:B4"})
		if worksheet.Content == nil || !strings.Contains(*worksheet.Content, `[["item",1],["豆",20],["米",3],["麦",4]]`) {
			t.Fatalf("the spreadsheet range edit or append did not persist: %#v", worksheet)
		}
		info := stage3Result[fileInfoResult](t, call(fileInfoTool, map[string]any{"path": path}))
		if len(info.Sheets) != 1 || info.Sheets[0].Name != "売上表" || info.Sheets[0].Rows != 4 {
			t.Fatalf("incorrect worksheet metadata: %#v", info)
		}
	})

	t.Run("word and batch", func(t *testing.T) {
		const path = "notes.docx"
		stage3Result[writeFileResult](t, call(writeFileTool, map[string]any{
			"path": path, "content": "# 見出し\n原文 & more\nsecond paragraph",
		}))
		first := read(map[string]any{"path": path, "length": 1})
		if first.Content == nil || !strings.Contains(*first.Content, "# 見出し") || first.NextOffset == nil ||
			first.RawXML == nil || *first.RawXML {
			t.Fatalf("invalid DOCX outline page: %#v", first)
		}
		stage3Result[editBlockResult](t, call(editBlockTool, map[string]any{
			"file_path": path, "old_string": "原文 & more", "new_string": "updated & verified",
		}))
		raw := read(map[string]any{"path": path, "options": map[string]any{"rawXml": true}})
		if raw.Content == nil || !strings.Contains(*raw.Content, "updated &amp; verified") {
			t.Fatalf("the DOCX XML edit did not persist: %#v", raw)
		}
		var raster bytes.Buffer
		if err := png.Encode(&raster, image.NewRGBA(image.Rect(0, 0, 1, 1))); err != nil {
			t.Fatal(err)
		}
		stage3Result[writeFileResult](t, call(writeFileTool, map[string]any{"path": "image.png", "content": base64.StdEncoding.EncodeToString(raster.Bytes())}))
		batch := stage3Result[batchResult](t, call(readMultipleFilesTool, map[string]any{"paths": []string{path, "image.png", "missing"}}))
		if len(batch.Files) != 3 || batch.Files[0].Format != "docx" ||
			batch.Files[1].MIMEType != "image/png" || batch.Files[2].Error != "PATH_NOT_FOUND" {
			t.Fatalf("batch did not preserve format and per-file errors: %#v", batch)
		}
	})

	t.Run("text variants", func(t *testing.T) {
		writeStage3File(t, filepath.Join(root, "utf16.txt"), "\xff\xfeT\x00h\x00e\x00r\x00e\x00\r\x00\n\x00=A")
		got := read(map[string]any{"path": "utf16.txt", "length": 1})
		if got.Content == nil || *got.Content != "There\r\n" || got.NextCursor == nil {
			t.Fatalf("incorrect UTF-16 first page: %#v", got)
		}
		tail := read(map[string]any{"path": "utf16.txt", "cursor": *got.NextCursor, "revision": got.FileRevision})
		if tail.Content == nil || *tail.Content != "䄽" || tail.HasMore {
			t.Fatalf("incorrect UTF-16 continuation: %#v", tail)
		}
		writeStage3File(t, filepath.Join(root, "similar.txt"), "original spelling\r\n")
		near := call(editBlockTool, map[string]any{
			"file_path": "similar.txt", "old_string": "original speling", "new_string": "new",
		})
		if near.err != nil || near.result == nil || !near.result.IsError || len(near.result.Content) < 2 {
			t.Fatalf("fuzzy conflict should include a suggestion: %#v", near)
		}
		if code, ok := near.result.Content[0].(*mcp.TextContent); !ok || code.Text != "EDIT_CONFLICT" {
			t.Fatal("fuzzy conflict did not return EDIT_CONFLICT")
		}
		if hint, ok := near.result.Content[1].(*mcp.TextContent); !ok || !strings.Contains(hint.Text, "original spelling") {
			t.Fatal("fuzzy diagnostic did not identify the exact candidate")
		}
		got = read(map[string]any{"path": "similar.txt"})
		if got.Content == nil || *got.Content != "original spelling\r\n" {
			t.Fatal("fuzzy edit changed the file")
		}
	})

	t.Run("workspace bounds and URL", func(t *testing.T) {
		requireToolError(t, call(readFileTool, map[string]any{"path": "file:///etc/hosts", "isUrl": true}), "URL_NOT_ALLOWED")
		requireToolError(t, call(readFileTool, map[string]any{"path": "https://localhost/", "isUrl": true}), "URL_NOT_ALLOWED")
		requireToolError(t, call(writePDFTool, map[string]any{
			"path": "report.pdf", "outputPath": "../report.pdf", "content": "# Report",
		}), "INVALID_PATH")
	})

	t.Run("render and edit PDF", func(t *testing.T) {
		if _, err := os.Stat("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"); err != nil {
			t.Skip("headless Chrome is required for the Markdown rendering test")
		}
		const path = "report.pdf"
		stage3Result[writePDFResult](t, call(writePDFTool, map[string]any{
			"path": path, "content": "# Original page\n\nA [test link](https://example.com/).\n\n![fixture](image.png)",
			"options": map[string]any{"pdf_options": map[string]any{"format": "A4"}, "document_title": "PDF test"},
		}))
		info := stage3Result[fileInfoResult](t, call(fileInfoTool, map[string]any{"path": path}))
		if info.TotalPages == nil || *info.TotalPages != 1 || info.Title != "PDF test" {
			t.Fatalf("unexpected generated PDF metadata: %#v", info)
		}
		imageRead := call(readFileTool, map[string]any{"path": path, "length": 1})
		imagePage := stage3Result[readFileResult](t, imageRead)
		if imagePage.Content == nil || !strings.Contains(*imagePage.Content, "<https://example.com/>") {
			t.Fatal("reading the PDF did not return its clickable URL")
		}
		foundImage := false
		for _, content := range imageRead.result.Content {
			if image, ok := content.(*mcp.ImageContent); ok && len(image.Data) > 0 {
				foundImage = true
			}
		}
		if !foundImage {
			t.Fatal("reading the PDF did not return its embedded image")
		}
		modified := stage3Result[writePDFResult](t, call(writePDFTool, map[string]any{
			"path": path, "outputPath": "modified.pdf",
			"content": []map[string]any{{"type": "insert", "pageIndex": 1, "markdown": "# Added page"}},
		}))
		if modified.OutputPath != "modified.pdf" {
			t.Fatalf("unexpected PDF destination: %#v", modified)
		}
		first := read(map[string]any{"path": "modified.pdf", "length": 1})
		if first.Content == nil || !strings.Contains(*first.Content, "Original page") || first.NextOffset == nil || *first.NextOffset != 1 {
			t.Fatalf("unexpected first PDF page: %#v", first)
		}
		tail := read(map[string]any{"path": "modified.pdf", "offset": 1})
		if tail.Content == nil || !strings.Contains(*tail.Content, "Added page") || tail.HasMore {
			t.Fatalf("the PDF insertion did not persist: %#v", tail)
		}
		stage3Result[editBlockResult](t, call(editBlockTool, map[string]any{
			"file_path": "modified.pdf", "range": "pages",
			"content": []map[string]any{{"type": "delete", "pageIndexes": []int{0}},
				{"type": "insert", "pageIndex": 1, "sourcePdfPath": path}},
		}))
		requireToolError(t, call(editBlockTool, map[string]any{
			"file_path": "modified.pdf", "range": "pages", "content": "# requires page operations",
		}), "INVALID_ARGUMENTS")
		readBack := read(map[string]any{"path": "modified.pdf"})
		if readBack.Content == nil || !strings.Contains(*readBack.Content, "## Page 1\n\nAdded page") ||
			!strings.Contains(*readBack.Content, "## Page 2\n\nOriginal page") {
			t.Fatalf("PDF removal or source-PDF insertion did not persist: %#v", readBack)
		}
	})
}
