package main

import (
	"context"
	"encoding/json"
	"regexp"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const (
	macPingTool     = "mac_ping"
	readFileTool    = "read_file"
	listFilesTool   = "list_files"
	listDirTool     = "list_directory"
	fileInfoTool    = "get_file_info"
	maxPathBytes    = 512
	maxContentBytes = 8 << 10
	maxListEntries  = 64
)

var (
	markerPattern   = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
	platformPattern = regexp.MustCompile(`^[a-z0-9]{1,16}$`)
)

type macPingResult struct {
	Status   string `json:"status"`
	Platform string `json:"platform"`
	Marker   string `json:"marker"`
}

type pathArgs struct {
	Path string `json:"path"`
}

func addAgentTools(server *mcp.Server, agent *agentRelay) {
	addAgentTool(server, agent, deviceTool(macPingTool, "Return the connected Mac CLI's probe marker.", "", true),
		func(_ struct{}, result macPingResult) bool {
			return result.Status == "ok" && markerPattern.MatchString(result.Marker) && platformPattern.MatchString(result.Platform)
		})
	addReadFileTool(server, agent)
	addDirectoryTools(server, agent)
	addFileOperations(server, agent)
	addSearchTools(server, agent)
	addProcessTools(server, agent)
	addDesktopTools(server, agent)
}

func deviceTool(name, description, parameter string, readOnly bool) *mcp.Tool {
	schema := map[string]any{"type": "object", "additionalProperties": false}
	if parameter != "" {
		schema["properties"] = map[string]any{
			parameter: stringSchema(1, maxPathBytes),
		}
		schema["required"] = []string{parameter}
	}
	return &mcp.Tool{
		Name: name, Description: description, InputSchema: schema,
		Annotations: &mcp.ToolAnnotations{ReadOnlyHint: readOnly},
		Meta: mcp.Meta{
			"securitySchemes": []map[string]any{{"type": "oauth2", "scopes": []string{mcpScope}}},
		},
	}
}

func addAgentTool[Args, Result any](server *mcp.Server, agent *agentRelay, tool *mcp.Tool, valid func(Args, Result) bool) {
	addLoggedTool(server, tool, func(ctx context.Context, _ *mcp.CallToolRequest, args Args) (*mcp.CallToolResult, Result, error) {
		var result Result
		response, err := agent.call(ctx, tool.Name, args)
		if err != nil {
			return nil, result, err
		}
		if err := json.Unmarshal(response, &result); err != nil || !valid(args, result) {
			if isDeviceAction(tool.Name) {
				return nil, result, errUnknownResult
			}
			return nil, result, errDeviceResult
		}
		return nil, result, nil
	})
}

func validDevicePath(value string, allowRoot bool) bool {
	if allowRoot && value == "." {
		return true
	}
	if value == "" || len(value) > maxPathBytes || strings.ContainsAny(value, "\x00\\") {
		return false
	}
	for part := range strings.SplitSeq(value, "/") {
		if part == "" || part == "." || part == ".." {
			return false
		}
	}
	return true
}
