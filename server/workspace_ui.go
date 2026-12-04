package main

import (
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const (
	workspaceUIURI          = "ui://personal-mac-mcp/workspace-v1.html"
	workspaceUIMIME         = "text/html;profile=mcp-app"
	workspaceDirectoryTool  = "workspace_directory_page"
	workspacePreviewTool    = "workspace_file_preview"
	workspaceSaveTool       = "workspace_save_markdown"
	maxDirectoryScanEntries = 10_000
)

//go:embed workspaceui/index.html
var workspaceUILayout string

//go:embed workspaceui/style.css
var workspaceUIStyle string

//go:embed workspaceui/markdown-it.min.js
var workspaceUIMarkdown string

//go:embed workspaceui/markdown-it.LICENSE
var workspaceUIMarkdownLicense string

//go:embed workspaceui/bridge.js
var workspaceUIBridge string

//go:embed workspaceui/app.js
var workspaceUIApp string

var (
	workspaceRevisionPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)
	workspaceScriptEnd       = regexp.MustCompile(`(?i)</script`)
)

type workspacePageArgs struct {
	Path     string `json:"path"`
	Offset   int    `json:"offset,omitempty"`
	Revision string `json:"revision,omitempty"`
}

type workspaceDirectoryPage struct {
	listFilesResult
	Revision   string `json:"revision"`
	NextOffset *int   `json:"next_offset"`
}

type workspacePreview struct {
	filePayload
	Offset   *int   `json:"offset,omitempty"`
	Size     *int   `json:"size,omitempty"`
	Revision string `json:"revision,omitempty"`
	Editable bool   `json:"editable,omitempty"`
}

type workspaceSaveArgs struct {
	Path     string `json:"path"`
	Content  string `json:"content"`
	Revision string `json:"revision"`
}

type workspaceSaveResult struct {
	Path     string `json:"path"`
	Size     *int   `json:"size"`
	Revision string `json:"revision"`
}

func useWorkspaceUI(tool *mcp.Tool) {
	tool.Meta["ui"] = map[string]any{"resourceUri": workspaceUIURI}
	tool.Meta["openai/outputTemplate"] = workspaceUIURI
}

func addWorkspaceUI(server *mcp.Server, agent *agentRelay, origin string) {
	escape := func(script string) string { return workspaceScriptEnd.ReplaceAllLiteralString(script, `<\/script`) }
	html := strings.NewReplacer(
		"/* workspace-style */", workspaceUIStyle,
		"/* workspace-markdown */", escape(workspaceUIMarkdown+"\n/*\n"+workspaceUIMarkdownLicense+"*/\n"),
		"/* workspace-app */", escape(workspaceUIBridge+"\n"+workspaceUIApp),
	).Replace(workspaceUILayout)
	server.AddResource(&mcp.Resource{
		URI: workspaceUIURI, Name: "Workspace files", MIMEType: workspaceUIMIME,
	}, func(context.Context, *mcp.ReadResourceRequest) (*mcp.ReadResourceResult, error) {
		return &mcp.ReadResourceResult{Contents: []*mcp.ResourceContents{{
			URI: workspaceUIURI, MIMEType: workspaceUIMIME, Text: html,
			Meta: mcp.Meta{
				"ui": map[string]any{
					"prefersBorder": true, "domain": origin,
					"csp": map[string]any{"connectDomains": []string{}, "resourceDomains": []string{}},
				},
				"openai/ui": map[string]any{"availableDisplayModes": []string{"inline", "fullscreen"}},
			},
		}}}, nil
	})

	pageTool := func(name, description string, maxOffset int) *mcp.Tool {
		return workspaceTool(name, description, true, []string{"path"}, map[string]any{
			"path": stringSchema(1, maxPathBytes), "offset": integerSchema(1, maxOffset),
			"revision": workspaceRevisionSchema(),
		})
	}
	addWorkspaceUITool(server, agent, pageTool(workspaceDirectoryTool,
		"Load one page of a Mac folder after local approval.", maxDirectoryScanEntries), "Directory loaded.", validWorkspaceDirectory)
	addWorkspaceUITool(server, agent, pageTool(workspacePreviewTool,
		"Preview an approved Mac file in the workspace panel.", maxPagedFileBytes), "File preview loaded.", validWorkspacePreview)
	addWorkspaceUITool(server, agent, workspaceTool(workspaceSaveTool,
		"Save an existing Markdown file after one-time approval in the Mac terminal, if its revision still matches.",
		false, []string{"path", "content", "revision"}, map[string]any{
			"path": stringSchema(1, maxPathBytes), "content": stringSchema(0, maxContentBytes),
			"revision": workspaceRevisionSchema(),
		}), "Markdown saved.", func(args workspaceSaveArgs, result workspaceSaveResult) bool {
		return result.Path == args.Path && validDevicePath(result.Path, false) &&
			result.Size != nil && *result.Size == len(args.Content) &&
			result.Revision == fmt.Sprintf("%x", sha256.Sum256([]byte(args.Content)))
	})
}

func workspaceRevisionSchema() map[string]any {
	return map[string]any{"type": "string", "pattern": workspaceRevisionPattern.String()}
}

func addWorkspaceUITool[Args, Result any](server *mcp.Server, agent *agentRelay, tool *mcp.Tool, message string, valid func(Args, Result) bool) {
	tool.Meta["ui"] = map[string]any{"visibility": []string{"app"}}
	tool.Meta["openai/visibility"] = "private"
	tool.Meta["openai/widgetAccessible"] = true
	addLoggedTool(server, tool, func(ctx context.Context, _ *mcp.CallToolRequest, args Args) (*mcp.CallToolResult, any, error) {
		reply, err := agent.call(ctx, tool.Name, args)
		if err != nil {
			return nil, nil, err
		}
		var result Result
		if err := json.Unmarshal(reply, &result); err != nil || !valid(args, result) {
			if isDeviceAction(tool.Name) {
				return nil, nil, errUnknownResult
			}
			return nil, nil, errDeviceResult
		}
		return &mcp.CallToolResult{
			Content: []mcp.Content{&mcp.TextContent{Text: message}},
			Meta:    mcp.Meta{"workspace": result},
		}, nil, nil
	})
}

func validWorkspaceDirectory(args workspacePageArgs, result workspaceDirectoryPage) bool {
	if !validListResult(args.Path, 1, result.listFilesResult) || !workspaceRevisionPattern.MatchString(result.Revision) ||
		(args.Revision != "" && args.Revision != result.Revision) || *result.Truncated != (result.NextOffset != nil) {
		return false
	}
	return result.NextOffset == nil || (len(result.Entries) > 0 &&
		*result.NextOffset == args.Offset+len(result.Entries) && *result.NextOffset <= maxDirectoryScanEntries)
}

func validWorkspacePreview(args workspacePageArgs, result workspacePreview) bool {
	if result.Path != args.Path || !validDevicePath(result.Path, false) || result.Error != "" {
		return false
	}
	if result.Content == nil {
		return args.Offset == 0 && result.Offset == nil && result.Size == nil && !result.Editable &&
			result.Revision == "" && validImageFile(result.MIMEType, result.Image)
	}
	return result.validText() && result.Offset != nil && *result.Offset == args.Offset &&
		result.Size != nil && *result.Size >= args.Offset+len(*result.Content) && *result.Size <= maxPagedFileBytes &&
		(len(*result.Content) > 0 || *result.Size == 0) && (!result.Editable || *result.Size <= maxContentBytes) &&
		workspaceRevisionPattern.MatchString(result.Revision) && (args.Revision == "" || args.Revision == result.Revision)
}
