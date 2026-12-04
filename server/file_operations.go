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
	editBlockTool         = "edit_block"
	moveFileTool          = "move_file"
	createDirectoryTool   = "create_directory"
	maxBatchFiles         = 8
	maxEditReplacements   = 100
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
	Path         string `json:"file_path"`
	OldString    string `json:"old_string"`
	NewString    string `json:"new_string"`
	Replacements int    `json:"expected_replacements,omitempty"`
	Origin       string `json:"origin,omitempty"`
}

type editBlockResult struct {
	Path         string `json:"path"`
	Size         *int   `json:"size"`
	Replacements int    `json:"replacements"`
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
	tool := workspaceTool(readMultipleFilesTool, "Read up to eight workspace files after the Mac owner approves the listed paths. Returns UTF-8 text, raster image previews, and per-file errors.", true,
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
			if file.Error == "" && !validDevicePath(file.Path, false) {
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
			case file.Content == nil && (file.MIMEType == "image/jpeg" || file.MIMEType == "image/png"):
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
		"NOT_DIRECTORY", "NOT_REGULAR_FILE", "FILE_TOO_LARGE", "INVALID_UTF8", "FILE_ACCESS_DENIED", "FILE_IO_ERROR":
		return true
	default:
		return false
	}
}

func addFileOperations(server *mcp.Server, agent *agentRelay) {
	addBatchReadTool(server, agent)
	path := stringSchema(1, maxPathBytes)
	content := stringSchema(0, maxContentBytes)
	origin := enumSchema("ui", "llm")
	validFile := func(path, expected string, size *int) bool {
		return path == expected && validDevicePath(path, false) && size != nil && *size >= 0 && *size <= maxPagedFileBytes
	}
	write := workspaceTool(writeFileTool, "Create, replace, or append to a UTF-8 file in the configured project workspace after approval in the Mac terminal.", false,
		[]string{"path", "content"}, map[string]any{"path": path, "content": content, "mode": enumSchema("rewrite", "append"), "origin": origin})
	addAgentTool(server, agent, write, func(args writeFileArgs, result writeFileResult) bool {
		mode := args.Mode
		if mode == "" {
			mode = "rewrite"
		}
		return validFile(result.Path, args.Path, result.Size) && result.Mode == mode
	})
	edit := workspaceTool(editBlockTool, "Replace exact text in an approved UTF-8 file when the match count equals expected_replacements (default 1).", false,
		[]string{"file_path", "old_string", "new_string"}, map[string]any{
			"file_path": path, "old_string": stringSchema(1, maxContentBytes), "new_string": content,
			"expected_replacements": integerSchema(1, maxEditReplacements), "origin": origin,
		})
	addAgentTool(server, agent, edit, func(args editBlockArgs, result editBlockResult) bool {
		count := max(1, args.Replacements)
		return validFile(result.Path, args.Path, result.Size) && result.Replacements == count
	})
	move := workspaceTool(moveFileTool, "Move or rename a workspace file or directory on the same volume. Approval includes permission to replace an existing destination if the filesystem allows it.", false,
		[]string{"source", "destination"}, map[string]any{"source": path, "destination": path})
	addAgentTool(server, agent, move, func(args moveFileArgs, result moveFileResult) bool {
		return result.moveFileArgs == args && validDevicePath(result.Source, false) && validDevicePath(result.Destination, false) &&
			(result.Type == "file" || result.Type == "directory")
	})
	create := workspaceTool(createDirectoryTool, "Create a directory and any missing parents in the configured project workspace after approval in the Mac terminal.", false,
		[]string{"path"}, map[string]any{"path": path})
	additive := false
	create.Annotations.DestructiveHint = &additive
	create.Annotations.IdempotentHint = true
	addAgentTool(server, agent, create, func(args pathArgs, result createDirectoryResult) bool {
		return result.Path == args.Path && validDevicePath(result.Path, false) && result.Created != nil
	})
}
