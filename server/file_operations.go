package main

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const (
	readMultipleFilesTool = "read_multiple_files"
	writeFileTool         = "write_file"
	writePDFTool          = "write_pdf"
	editBlockTool         = "edit_block"
	moveFileTool          = "move_file"
	createDirectoryTool   = "create_directory"
	maxBatchFiles         = 8
	maxEditReplacements   = 100
	maxDocumentBytes      = 20 << 20
	maxWriteInputBytes    = 48 << 10
)

type batchArgs struct {
	Paths []string `json:"paths"`
}

type batchEntry struct {
	readFileResult
	Error string `json:"error,omitempty"`
}

type batchResult struct {
	Files []batchEntry `json:"files"`
}

type writeFileArgs struct {
	Path    string `json:"path"`
	Content string `json:"content"`
	Mode    string `json:"mode,omitempty"`
	Origin  string `json:"origin,omitempty"`
}

type writeFileResult struct {
	Path string `json:"path"`
	Mode string `json:"mode"`
	Size *int   `json:"size"`
}

type editBlockArgs struct {
	Path         string          `json:"file_path"`
	OldString    *string         `json:"old_string,omitempty"`
	NewString    *string         `json:"new_string,omitempty"`
	Replacements int             `json:"expected_replacements,omitempty"`
	Origin       string          `json:"origin,omitempty"`
	Range        string          `json:"range,omitempty"`
	Content      json.RawMessage `json:"content,omitempty"`
	Options      map[string]any  `json:"options,omitempty"`
}

type editBlockResult struct {
	Path         string `json:"path"`
	Size         *int   `json:"size"`
	Replacements int    `json:"replacements"`
	OutputPath   string `json:"output_path,omitempty"`
	Suggestion   string `json:"suggestion,omitempty"`
	Line         int    `json:"line,omitempty"`
	Similarity   int    `json:"similarity,omitempty"`
}

type writePDFArgs struct {
	Path       string          `json:"path"`
	Content    json.RawMessage `json:"content"`
	OutputPath string          `json:"outputPath,omitempty"`
	Options    map[string]any  `json:"options,omitempty"`
}

type writePDFResult struct {
	Path       string `json:"path"`
	OutputPath string `json:"output_path"`
	Size       *int   `json:"size"`
}

type moveFileArgs struct {
	Source      string `json:"source"`
	Destination string `json:"destination"`
}

type moveFileResult struct {
	moveFileArgs
	Type string `json:"type"`
}

type createDirectoryResult struct {
	Path    string `json:"path"`
	Created *bool  `json:"created"`
}

func stringSchema(min, max int) map[string]any {
	return map[string]any{"type": "string", "minLength": min, "maxLength": max}
}

func integerSchema(min, max int) map[string]any {
	return map[string]any{"type": "integer", "minimum": min, "maximum": max}
}

func enumSchema(values ...string) map[string]any {
	return map[string]any{"type": "string", "enum": values}
}

func workspaceTool(name, description string, readOnly bool, required []string, properties map[string]any) *mcp.Tool {
	tool := deviceTool(name, description, "", readOnly)
	tool.InputSchema = map[string]any{
		"type": "object", "additionalProperties": false, "required": required, "properties": properties,
	}
	closed := false
	tool.Annotations.OpenWorldHint = &closed
	return tool
}

func addBatchReadTool(server *mcp.Server, agent *agentRelay) {
	tool := workspaceTool(readMultipleFilesTool, "Read the first page or preview of up to eight workspace files. Each file reports its own continuation or error. Use read_file to continue.", true,
		[]string{"paths"}, map[string]any{"paths": map[string]any{
			"type": "array", "minItems": 1, "maxItems": maxBatchFiles, "items": stringSchema(1, maxPathBytes),
		}})
	addLoggedTool(server, tool, func(ctx context.Context, _ *mcp.CallToolRequest, args batchArgs) (*mcp.CallToolResult, batchResult, error) {
		reply, err := agent.call(ctx, readMultipleFilesTool, args)
		if err != nil {
			return nil, batchResult{}, err
		}
		var batch struct {
			Files []filePayload `json:"files"`
		}
		if err := json.Unmarshal(reply, &batch); err != nil || len(batch.Files) != len(args.Paths) {
			return nil, batchResult{}, errDeviceResult
		}
		content := make([]mcp.Content, 0, len(batch.Files)*2)
		output := batchResult{Files: make([]batchEntry, 0, len(batch.Files))}
		for index, file := range batch.Files {
			if file.Path != args.Paths[index] {
				return nil, batchResult{}, errDeviceResult
			}
			if file.Error == "" && !validDevicePath(file.Path, file.Format == "directory") {
				return nil, batchResult{}, errDeviceResult
			}
			switch {
			case file.Error != "":
				if file.Content != nil || file.Image != nil || file.MIMEType != "" || !validBatchError(file.Error) {
					return nil, batchResult{}, errDeviceResult
				}
				content = append(content, &mcp.TextContent{Text: fmt.Sprintf("File %q: %s", file.Path, file.Error)})
			case file.validText():
				content = append(content, &mcp.TextContent{Text: fmt.Sprintf("File %q\n%s", file.Path, *file.Content)})
				images, valid := file.imageContents()
				if !valid {
					return nil, batchResult{}, errDeviceResult
				}
				content = append(content, images...)
			case file.Content == nil && file.MIMEType != "":
				if validImageFile(file.MIMEType, file.Image) {
					content = append(content, &mcp.TextContent{Text: fmt.Sprintf("File %q", file.Path)},
						&mcp.ImageContent{Data: file.Image, MIMEType: file.MIMEType})
				} else {
					file.MIMEType = ""
					file.Error = "INVALID_IMAGE"
					content = append(content, &mcp.TextContent{Text: fmt.Sprintf("File %q: %s", file.Path, file.Error)})
				}
			default:
				return nil, batchResult{}, errDeviceResult
			}
			output.Files = append(output.Files, batchEntry{readFileResult: file.readFileResult, Error: file.Error})
		}
		return &mcp.CallToolResult{Content: content}, output, nil
	})
}

func validBatchError(code string) bool {
	switch code {
	case "BATCH_LIMIT", "INVALID_PATH", "PATH_NOT_FOUND", "PATH_SYMLINK", "PATH_HARDLINK", "PATH_CHANGED",
		"NOT_DIRECTORY", "NOT_REGULAR_FILE", "FILE_TOO_LARGE", "INVALID_UTF8", "FILE_ACCESS_DENIED", "FILE_IO_ERROR",
		"INVALID_DOCUMENT", "UNSUPPORTED_FILE_TYPE", "INVALID_IMAGE", "PAGE_ITEM_TOO_LARGE", "SHEET_NOT_FOUND":
		return true
	default:
		return false
	}
}

func addFileOperations(server *mcp.Server, agent *agentRelay) {
	addBatchReadTool(server, agent)
	path := stringSchema(1, maxPathBytes)
	content := stringSchema(0, maxWriteInputBytes)
	origin := enumSchema("ui", "llm")
	options := map[string]any{"type": "object"}
	validFile := func(path, expected string, size *int) bool {
		return path == expected && validDevicePath(path, false) && size != nil && *size >= 0 && *size <= maxDocumentBytes
	}
	write := workspaceTool(writeFileTool, "Write or append text, write/append Excel from a JSON array or sheet map, create Word/PDF from text or Markdown, or replace an image with base64.", false,
		[]string{"path", "content"}, map[string]any{"path": path, "content": content, "mode": enumSchema("rewrite", "append"), "origin": origin})
	addAgentTool(server, agent, write, func(args writeFileArgs, result writeFileResult) bool {
		mode := args.Mode
		if mode == "" {
			mode = "rewrite"
		}
		return validFile(result.Path, args.Path, result.Size) && result.Mode == mode
	})
	pdf := workspaceTool(writePDFTool, "Create a PDF from Markdown or modify a PDF with zero-based insert and delete operations. Inserts may use Markdown or sourcePdfPath. Optionally write to outputPath.", false,
		[]string{"path", "content"}, map[string]any{"path": path, "outputPath": path, "options": options,
			"content": map[string]any{"anyOf": []map[string]any{content, {"type": "array", "maxItems": 64, "items": options}}},
		})
	addAgentTool(server, agent, pdf, func(args writePDFArgs, result writePDFResult) bool {
		output := args.OutputPath
		if output == "" {
			output, _ = args.Options["outputPath"].(string)
		}
		if output == "" {
			output = args.Path
		}
		return result.Path == args.Path && validDevicePath(result.Path, false) && validFile(result.OutputPath, output, result.Size)
	})
	edit := workspaceTool(editBlockTool, "Replace exact text or DOCX XML using old_string and new_string. Use range and content for Excel cells, DOCX structured replacements, or PDF page operations.", false,
		[]string{"file_path"}, map[string]any{
			"file_path": path, "old_string": content, "new_string": content,
			"range": stringSchema(0, maxPathBytes), "content": map[string]any{}, "options": options,
			"expected_replacements": integerSchema(1, maxEditReplacements), "origin": origin,
		})
	validEdit := func(args editBlockArgs, result editBlockResult) bool {
		if args.Range != "" {
			destination, _ := args.Options["outputPath"].(string)
			if result.OutputPath != "" && result.OutputPath != args.Path &&
				(result.OutputPath != destination || !validDevicePath(result.OutputPath, false)) {
				return false
			}
			return validFile(result.Path, args.Path, result.Size) && result.Replacements >= 1 &&
				result.Replacements <= maxEditReplacements
		}
		count := max(1, args.Replacements)
		return validFile(result.Path, args.Path, result.Size) && result.Replacements == count
	}
	addLoggedTool(server, edit, func(ctx context.Context, _ *mcp.CallToolRequest, args editBlockArgs) (*mcp.CallToolResult, editBlockResult, error) {
		var result editBlockResult
		raw, err := agent.call(ctx, editBlockTool, args)
		if err != nil {
			return nil, result, err
		}
		if json.Unmarshal(raw, &result) != nil {
			return nil, result, errUnknownResult
		}
		if result.Size == nil && result.Path == args.Path && args.Range == "" && result.Line > 0 &&
			result.Similarity > 50 && result.Similarity <= 100 && len(result.Suggestion) > 0 && len(result.Suggestion) <= 4096 {
			return &mcp.CallToolResult{IsError: true, Content: []mcp.Content{
				&mcp.TextContent{Text: "EDIT_CONFLICT"},
				&mcp.TextContent{Text: fmt.Sprintf("Closest text at line %d (%d%% similarity). Use its exact text to edit:\n%s",
					result.Line, result.Similarity, result.Suggestion)},
			}}, editBlockResult{}, nil
		}
		if !validEdit(args, result) {
			return nil, result, errUnknownResult
		}
		return nil, result, nil
	})
	move := workspaceTool(moveFileTool, "Move or rename a workspace file or directory, including across volumes. This can replace an existing destination if the filesystem allows it.", false,
		[]string{"source", "destination"}, map[string]any{"source": path, "destination": path})
	addAgentTool(server, agent, move, func(args moveFileArgs, result moveFileResult) bool {
		return result.moveFileArgs == args && validDevicePath(result.Source, false) && validDevicePath(result.Destination, false) &&
			(result.Type == "file" || result.Type == "directory")
	})
	create := workspaceTool(createDirectoryTool, "Create a directory and any missing parents in the configured project workspace.", false,
		[]string{"path"}, map[string]any{"path": path})
	additive := false
	create.Annotations.DestructiveHint = &additive
	create.Annotations.IdempotentHint = true
	addAgentTool(server, agent, create, func(args pathArgs, result createDirectoryResult) bool {
		return result.Path == args.Path && validDevicePath(result.Path, false) && result.Created != nil
	})
}
