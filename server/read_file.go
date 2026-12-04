package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"net/url"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	_ "golang.org/x/image/webp"
)

const (
	maxImageFileBytes = 256 << 10
	maxImageFileSide  = 2048
	maxTextReadBytes  = 64 << 10
	maxFileOffset     = 1<<53 - 1
	maxURLBytes       = 4096
)

type readFileArgs struct {
	Path     string         `json:"path"`
	Offset   *int           `json:"offset,omitempty"`
	Length   *int           `json:"length,omitempty"`
	Cursor   *int           `json:"cursor,omitempty"`
	Revision string         `json:"revision,omitempty"`
	Origin   string         `json:"origin,omitempty"`
	IsURL    bool           `json:"isUrl,omitempty"`
	Sheet    string         `json:"sheet,omitempty"`
	Range    string         `json:"range,omitempty"`
	Options  map[string]any `json:"options,omitempty"`
}

type readFileResult struct {
	Path               string  `json:"path"`
	Content            *string `json:"content,omitempty"`
	MIMEType           string  `json:"mime_type,omitempty"`
	HasMore            bool    `json:"has_more"`
	NextCursor         *int    `json:"next_cursor,omitempty"`
	NextOffset         *int    `json:"next_offset,omitempty"`
	FileRevision       string  `json:"revision,omitempty"`
	Format             string  `json:"format,omitempty"`
	Unit               string  `json:"unit,omitempty"`
	TotalUnits         *int    `json:"total_units,omitempty"`
	TotalPages         *int    `json:"total_pages,omitempty"`
	Title              string  `json:"title,omitempty"`
	Author             string  `json:"author,omitempty"`
	ImagesOmitted      bool    `json:"images_omitted,omitempty"`
	NextImagePage      *int    `json:"next_image_page,omitempty"`
	NextImageOffset    *int    `json:"next_image_offset,omitempty"`
	RawXML             *bool   `json:"docx_raw_xml,omitempty"`
	DirectoryTruncated bool    `json:"directory_truncated,omitempty"`
}

type pageImage struct {
	Page     int    `json:"page"`
	MIMEType string `json:"mime_type"`
	Image    []byte `json:"image"`
}

type filePayload struct {
	readFileResult
	Image  []byte      `json:"image,omitempty"`
	Images []pageImage `json:"images,omitempty"`
	Error  string      `json:"error,omitempty"`
}

func (file filePayload) validText() bool {
	return file.Content != nil && file.Image == nil && file.MIMEType == "" &&
		len(*file.Content) <= maxTextReadBytes && !strings.ContainsRune(*file.Content, 0) &&
		(file.FileRevision == "" || workspaceRevisionPattern.MatchString(file.FileRevision)) &&
		(!file.HasMore || len(*file.Content) > 0) &&
		(file.NextCursor == nil || (file.HasMore && *file.NextCursor > 0 && *file.NextCursor <= maxFileOffset)) &&
		(file.NextOffset == nil || (file.HasMore && *file.NextOffset > 0 && *file.NextOffset <= maxFileOffset)) &&
		(!file.HasMore || file.NextCursor != nil || file.NextOffset != nil) &&
		(file.TotalUnits == nil || (*file.TotalUnits >= 0 && *file.TotalUnits <= maxFileOffset &&
			(file.NextOffset == nil || *file.NextOffset < *file.TotalUnits)))
}

func (file filePayload) imageContents() ([]mcp.Content, bool) {
	if len(file.Images) == 0 {
		return nil, true
	}
	if file.Format != "pdf" || file.TotalPages == nil || len(file.Images) > 8 {
		return nil, false
	}
	var contents []mcp.Content
	budget := 80 << 10
	for _, image := range file.Images {
		budget -= len(image.Image)
		if budget < 0 || image.Page < 1 || image.Page > *file.TotalPages || !validImageFile(image.MIMEType, image.Image) {
			return nil, false
		}
		contents = append(contents, &mcp.TextContent{Text: fmt.Sprintf("Image from PDF page %d", image.Page)},
			&mcp.ImageContent{Data: image.Image, MIMEType: image.MIMEType})
	}
	return contents, true
}

func validReadPath(args readFileArgs, file filePayload) bool {
	if file.Path != args.Path {
		return false
	}
	if !args.IsURL {
		return validDevicePath(file.Path, file.Format == "directory")
	}
	address, err := url.Parse(file.Path)
	return err == nil && len(file.Path) <= maxURLBytes && address.Hostname() != "" && address.User == nil &&
		(address.Scheme == "http" || address.Scheme == "https")
}

func addReadFileTool(server *mcp.Server, agent *agentRelay) {
	tool := deviceTool(readFileTool, "Read workspace text, images, Excel, Word, PDF, or a public HTTP(S) URL. If has_more is true, use next_cursor as cursor for text or next_offset as offset for documents. Reuse revision and the same sheet, range and options. For DOCX, pass options.rawXml equal to docx_raw_xml. For additional PDF images, use offset=next_image_page-1, length=1 and options.imageOffset=next_image_offset.", "path", true)
	useWorkspaceUI(tool)
	tool.Meta["openai/widgetAccessible"] = true
	properties := tool.InputSchema.(map[string]any)["properties"].(map[string]any)
	properties["path"] = stringSchema(1, maxURLBytes)
	properties["isUrl"] = map[string]any{"type": "boolean", "description": "Fetch a public HTTP(S) URL. Defaults to false for workspace paths."}
	properties["sheet"] = stringSchema(1, maxPathBytes)
	properties["range"] = stringSchema(1, maxPathBytes)
	properties["options"] = map[string]any{"type": "object", "properties": map[string]any{
		"rawXml":        map[string]any{"type": "boolean"},
		"svgAsImage":    map[string]any{"type": "boolean"},
		"includeImages": map[string]any{"type": "boolean"},
		"imageOffset":   integerSchema(0, maxFileOffset),
	}}
	properties["offset"] = map[string]any{
		"type": "integer", "minimum": -maxFileOffset, "maximum": maxFileOffset,
		"description": "Zero-based start line for text. A negative value reads from the end and ignores length.",
	}
	properties["length"] = map[string]any{
		"type": "integer", "minimum": 1, "maximum": maxFileOffset,
		"description": "Maximum number of text lines per page (default 1000).",
	}
	properties["cursor"] = map[string]any{"type": "integer", "minimum": 0, "maximum": maxFileOffset,
		"description": "Byte position returned as next_cursor by the preceding page. Use without offset."}
	properties["revision"] = map[string]any{"type": "string", "pattern": "^[0-9a-f]{64}$",
		"description": "Revision returned by the preceding page to detect changes while reading."}
	properties["origin"] = enumSchema("ui", "llm")
	addLoggedTool(server, tool, func(ctx context.Context, _ *mcp.CallToolRequest, args readFileArgs) (*mcp.CallToolResult, readFileResult, error) {
		reply, err := agent.call(ctx, readFileTool, args)
		if err != nil {
			return nil, readFileResult{}, err
		}
		var file filePayload
		if err := json.Unmarshal(reply, &file); err != nil || file.Error != "" || !validReadPath(args, file) {
			return nil, readFileResult{}, errDeviceResult
		}
		if file.validText() {
			if (args.Revision != "" && args.Revision != file.FileRevision) ||
				(args.Cursor != nil && file.NextCursor != nil && *file.NextCursor <= *args.Cursor) {
				return nil, readFileResult{}, errDeviceResult
			}
			images, valid := file.imageContents()
			if !valid {
				return nil, readFileResult{}, errDeviceResult
			}
			var contents []mcp.Content
			if len(images) > 0 {
				contents = append([]mcp.Content{&mcp.TextContent{Text: *file.Content}}, images...)
			}
			meta := mcp.Meta{
				"workspace_partial": file.HasMore || args.Offset != nil || args.Length != nil || args.Cursor != nil || file.Format != "",
			}
			if file.Unit != "" || args.IsURL {
				meta["workspace_read_args"] = args
			}
			return &mcp.CallToolResult{Meta: meta, Content: contents}, file.readFileResult, nil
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
