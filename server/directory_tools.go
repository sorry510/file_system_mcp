package main

import (
	"regexp"
	"strings"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const maxListDepth = 16

var permissionsPattern = regexp.MustCompile(`^[0-7]{3}$`)

type listDirArgs struct {
	Path     string `json:"path"`
	Depth    int    `json:"depth,omitempty"`
	Origin   string `json:"origin,omitempty"`
	Offset   int    `json:"offset,omitempty"`
	Revision string `json:"revision,omitempty"`
}

type listFilesResult struct {
	Path    string `json:"path"`
	Entries []struct {
		Path string `json:"path"`
		Type string `json:"type"`
	} `json:"entries"`
	Truncated      *bool  `json:"truncated"`
	ListRevision   string `json:"revision,omitempty"`
	ListNextOffset *int   `json:"next_offset,omitempty"`
}

type fileInfoResult struct {
	Path        string     `json:"path"`
	Type        string     `json:"type"`
	Size        *int64     `json:"size"`
	CreatedAt   time.Time  `json:"created_at"`
	ModifiedAt  time.Time  `json:"modified_at"`
	AccessedAt  *time.Time `json:"accessed_at,omitempty"`
	Permissions string     `json:"permissions"`
	Format      string     `json:"format,omitempty"`
	FormatError string     `json:"format_error,omitempty"`
	LineCount   *int       `json:"line_count,omitempty"`
	Width       *int       `json:"width,omitempty"`
	Height      *int       `json:"height,omitempty"`
	TotalPages  *int       `json:"total_pages,omitempty"`
	Title       string     `json:"title,omitempty"`
	Author      string     `json:"author,omitempty"`
	Sheets      []struct {
		Name    string `json:"name"`
		Rows    int    `json:"rows"`
		Columns int    `json:"columns"`
	} `json:"sheets,omitempty"`
}

func addDirectoryTools(server *mcp.Server, agent *agentRelay) {
	addAgentTool(server, agent, deviceTool(listFilesTool, "List one workspace directory. Use . for the workspace itself.", "path", true),
		func(args pathArgs, result listFilesResult) bool { return validListResult(args.Path, 1, result) })

	tool := deviceTool(listDirTool, "List a workspace directory recursively. Use . for the workspace itself. If next_offset is returned, repeat the same path and depth with that offset and the same revision.", "path", true)
	useWorkspaceUI(tool)
	properties := tool.InputSchema.(map[string]any)["properties"].(map[string]any)
	properties["origin"] = enumSchema("ui", "llm")
	properties["offset"] = integerSchema(1, maxDirectoryScanEntries)
	properties["revision"] = map[string]any{"type": "string", "pattern": "^[0-9a-f]{64}$"}
	properties["depth"] = map[string]any{
		"type": "integer", "minimum": 1, "maximum": maxListDepth,
		"description": "Levels to inspect (default 2). Use depth 1 for the interactive tree, which loads each folder on demand.",
	}
	addAgentTool(server, agent, tool, func(args listDirArgs, result listFilesResult) bool {
		depth := args.Depth
		if depth == 0 {
			depth = 2
		}
		return validListResult(args.Path, depth, result) &&
			(args.Revision == "" || args.Revision == result.ListRevision) &&
			(result.ListNextOffset == nil || (*result.Truncated && len(result.Entries) > 0 &&
				*result.ListNextOffset == args.Offset+len(result.Entries) && *result.ListNextOffset <= maxDirectoryScanEntries))
	})

	addAgentTool(server, agent, deviceTool(fileInfoTool, "Read file or directory metadata in the Mac workspace.", "path", true),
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
