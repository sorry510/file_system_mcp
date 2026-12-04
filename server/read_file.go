package main

import (
	"bytes"
	"context"
	"encoding/json"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	_ "golang.org/x/image/webp"
)

const (
	maxImageFileBytes = 256 << 10
	maxImageFileSide  = 2048
	maxPagedFileBytes = 1 << 20
	maxReadLines      = 1000
)

type readFileArgs struct {
	Path   string `json:"path"`
	Offset *int   `json:"offset,omitempty"`
	Length *int   `json:"length,omitempty"`
}

type readFileResult struct {
	Path     string  `json:"path"`
	Content  *string `json:"content,omitempty"`
	MIMEType string  `json:"mime_type,omitempty"`
}

type filePayload struct {
	readFileResult
	Image []byte `json:"image,omitempty"`
	Error string `json:"error,omitempty"`
}

func (file filePayload) validText() bool {
	return file.Content != nil && file.Image == nil && file.MIMEType == "" &&
		len(*file.Content) <= maxContentBytes && !strings.ContainsRune(*file.Content, 0)
}

func addReadFileTool(server *mcp.Server, agent *agentRelay) {
	tool := deviceTool(readFileTool, "Read UTF-8 text or preview a PNG, JPEG, GIF, or WebP in the Mac workspace. Waits for one-time approval in the Mac terminal.", "path", true)
	useWorkspaceUI(tool)
	properties := tool.InputSchema.(map[string]any)["properties"].(map[string]any)
	properties["offset"] = map[string]any{
		"type": "integer", "minimum": -maxPagedFileBytes, "maximum": maxPagedFileBytes,
		"description": "Zero-based start line for text. A negative value reads from the end and ignores length.",
	}
	properties["length"] = map[string]any{
		"type": "integer", "minimum": 1, "maximum": maxReadLines,
		"description": "Maximum number of text lines to read (default 1000 when paging).",
	}
	addLoggedTool(server, tool, func(ctx context.Context, _ *mcp.CallToolRequest, args readFileArgs) (*mcp.CallToolResult, readFileResult, error) {
		reply, err := agent.call(ctx, readFileTool, args)
		if err != nil {
			return nil, readFileResult{}, err
		}
		var file filePayload
		if err := json.Unmarshal(reply, &file); err != nil || file.Error != "" || file.Path != args.Path || !validDevicePath(file.Path, false) {
			return nil, readFileResult{}, errDeviceResult
		}
		if file.validText() {
			return &mcp.CallToolResult{Meta: mcp.Meta{
				"workspace_partial": args.Offset != nil || args.Length != nil,
			}}, file.readFileResult, nil
		}
		if file.Content != nil || !validImageFile(file.MIMEType, file.Image) {
			return nil, readFileResult{}, errDeviceResult
		}
		return &mcp.CallToolResult{
			Content: []mcp.Content{&mcp.ImageContent{Data: file.Image, MIMEType: file.MIMEType}},
		}, file.readFileResult, nil
	})
}

func validImageFile(mimeType string, data []byte) bool {
	if len(data) == 0 || len(data) > maxImageFileBytes {
		return false
	}
	switch mimeType {
	case "image/jpeg", "image/png", "image/gif", "image/webp":
	default:
		return false
	}
	cfg, format, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || mimeType != "image/"+format || cfg.Width < 1 || cfg.Width > maxImageFileSide ||
		cfg.Height < 1 || cfg.Height > maxImageFileSide {
		return false
	}
	_, _, err = image.Decode(bytes.NewReader(data))
	return err == nil
}
