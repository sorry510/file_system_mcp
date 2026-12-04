package main

import (
	"regexp"
	"strings"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const maxListDepth = 4

var permissionsPattern = regexp.MustCompile(`^[0-7]{3}$`)

type listDirArgs struct {
	Path  string `json:"path"`
	Depth int    `json:"depth,omitempty"`
}

type listFilesResult struct {
	Path    string `json:"path"`
	Entries []struct {
		Path string `json:"path"`
		Type string `json:"type"`
	} `json:"entries"`
	Truncated *bool `json:"truncated"`
}

type fileInfoResult struct {
	Path        string    `json:"path"`
	Type        string    `json:"type"`
	Size        *int64    `json:"size"`
	CreatedAt   time.Time `json:"created_at"`
	ModifiedAt  time.Time `json:"modified_at"`
	Permissions string    `json:"permissions"`
}

func addDirectoryTools(server *mcp.Server, agent *agentRelay) {
	addAgentTool(server, agent, deviceTool(listFilesTool, "List one workspace directory after one-time approval in the Mac terminal. Use . for the workspace itself.", "path", true),
		func(args pathArgs, result listFilesResult) bool { return validListResult(args.Path, 1, result) })

	tool := deviceTool(listDirTool, "List a workspace directory recursively after one-time approval in the Mac terminal. Use . for the workspace itself.", "path", true)
	useWorkspaceUI(tool)
	properties := tool.InputSchema.(map[string]any)["properties"].(map[string]any)
	properties["depth"] = map[string]any{
		"type": "integer", "minimum": 1, "maximum": maxListDepth,
		"description": "Levels to inspect (default 2). Use depth 1 for the interactive tree, which loads each folder on demand.",
	}
	addAgentTool(server, agent, tool, func(args listDirArgs, result listFilesResult) bool {
		depth := args.Depth
		if depth == 0 {
			depth = 2
		}
		return validListResult(args.Path, depth, result)
	})

	addAgentTool(server, agent, deviceTool(fileInfoTool, "Read file or directory metadata after one-time approval in the Mac terminal.", "path", true),
		func(args pathArgs, result fileInfoResult) bool {
			return result.Path == args.Path && validDevicePath(result.Path, true) &&
				(result.Type == "file" || result.Type == "directory" || result.Type == "other") &&
				result.Size != nil && *result.Size >= 0 && !result.CreatedAt.IsZero() && !result.ModifiedAt.IsZero() &&
				permissionsPattern.MatchString(result.Permissions)
		})
}

func validListResult(base string, depth int, result listFilesResult) bool {
	if result.Path != base || !validDevicePath(base, true) || depth < 1 || depth > maxListDepth ||
		result.Entries == nil || len(result.Entries) > maxListEntries || result.Truncated == nil {
		return false
	}
	for _, entry := range result.Entries {
		if !validDevicePath(entry.Path, false) {
			return false
		}
		if base != "." && !strings.HasPrefix(entry.Path, base+"/") {
			return false
		}
		if strings.Count(strings.TrimPrefix(entry.Path, base+"/"), "/") >= depth {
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
