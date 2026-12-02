package main

import (
	"context"
	"encoding/json"
	"path"
	"regexp"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const (
	macPingTool     = "mac_ping"
	readFileTool    = "read_file"
	listFilesTool   = "list_files"
	runTaskTool     = "run_task"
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

type taskArgs struct {
	Name string `json:"name"`
}

type readFileResult struct {
	Path    string  `json:"path"`
	Content *string `json:"content"`
}

type listFilesResult struct {
	Path    string `json:"path"`
	Entries []struct {
		Path string `json:"path"`
		Type string `json:"type"`
	} `json:"entries"`
	Truncated *bool `json:"truncated"`
}

type runTaskResult struct {
	ExitCode  json.RawMessage `json:"exit_code"`
	Output    *string         `json:"output"`
	TimedOut  *bool           `json:"timed_out"`
	Truncated *bool           `json:"truncated"`
}

func addAgentTools(server *mcp.Server, agent *agentRelay) {
	addAgentTool(server, agent, deviceTool(macPingTool, "Return the connected Mac CLI's probe marker.", "", true),
		func(_ struct{}, result macPingResult) bool {
			return result.Status == "ok" && markerPattern.MatchString(result.Marker) && platformPattern.MatchString(result.Platform)
		})
	addAgentTool(server, agent, deviceTool(readFileTool, "Read a UTF-8 text file relative to the Mac's configured workspace.", "path", true),
		func(args pathArgs, result readFileResult) bool {
			return result.Path == args.Path && validDevicePath(result.Path, false) &&
				result.Content != nil && len(*result.Content) <= maxContentBytes && !strings.ContainsRune(*result.Content, 0)
		})
	addAgentTool(server, agent, deviceTool(listFilesTool, "List one workspace directory. Use . for the workspace itself.", "path", true),
		validListResult)
	task := deviceTool(runTaskTool, "Run the Mac owner's configured short task by name. It can change local state.", "name", false)
	task.OutputSchema = map[string]any{
		"type":     "object",
		"required": []string{"exit_code", "output", "timed_out", "truncated"},
		"properties": map[string]any{
			"exit_code": map[string]any{"type": []string{"integer", "null"}},
			"output":    map[string]any{"type": "string"},
			"timed_out": map[string]any{"type": "boolean"},
			"truncated": map[string]any{"type": "boolean"},
		},
	}
	addAgentTool(server, agent, task, validTaskResult)
	addDesktopTools(server, agent)
}

func deviceTool(name, description, parameter string, readOnly bool) *mcp.Tool {
	schema := map[string]any{"type": "object", "additionalProperties": false}
	if parameter != "" {
		limit := maxPathBytes
		if parameter == "name" {
			limit = 64
		}
		schema["properties"] = map[string]any{
			parameter: map[string]any{"type": "string", "minLength": 1, "maxLength": limit},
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

func validListResult(args pathArgs, result listFilesResult) bool {
	if result.Path != args.Path || !validDevicePath(result.Path, true) ||
		result.Entries == nil || len(result.Entries) > maxListEntries || result.Truncated == nil {
		return false
	}
	for _, entry := range result.Entries {
		if !validDevicePath(entry.Path, false) || path.Dir(entry.Path) != result.Path {
			return false
		}
		switch entry.Type {
		case "file", "directory", "symlink", "other":
		default:
			return false
		}
	}
	return true
}

func validTaskResult(_ taskArgs, result runTaskResult) bool {
	if result.Output == nil || len(*result.Output) > maxContentBytes ||
		result.TimedOut == nil || result.Truncated == nil {
		return false
	}
	if string(result.ExitCode) == "null" {
		return true
	}
	var exitCode int
	return !*result.TimedOut && json.Unmarshal(result.ExitCode, &exitCode) == nil &&
		exitCode >= 0 && exitCode <= 255
}
