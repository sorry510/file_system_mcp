package main

import (
	"strings"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const (
	startSearchTool = "start_search"
	getSearchTool   = "get_more_search_results"
	stopSearchTool  = "stop_search"
	listSearchTool  = "list_searches"
	maxSearchHits   = 200
	maxSearchAround = 5
	maxSearchRows   = maxSearchHits * (2*maxSearchAround + 1)
	maxSearchPage   = 100
	maxSearches     = 4
)

type startSearchArgs struct {
	Path             string `json:"path"`
	Pattern          string `json:"pattern"`
	SearchType       string `json:"searchType,omitempty"`
	FilePattern      string `json:"filePattern,omitempty"`
	IgnoreCase       *bool  `json:"ignoreCase,omitempty"`
	MaxResults       int    `json:"maxResults,omitempty"`
	IncludeHidden    *bool  `json:"includeHidden,omitempty"`
	ContextLines     *int   `json:"contextLines,omitempty"`
	TimeoutMS        int    `json:"timeout_ms,omitempty"`
	EarlyTermination *bool  `json:"earlyTermination,omitempty"`
	LiteralSearch    *bool  `json:"literalSearch,omitempty"`
	Origin           string `json:"origin,omitempty"`
}

type searchID struct {
	SessionID string `json:"sessionId"`
}

type searchPageArgs struct {
	searchID
	Offset int `json:"offset,omitempty"`
	Length int `json:"length,omitempty"`
}

type searchState struct {
	searchID
	Path         string `json:"path"`
	IsComplete   *bool  `json:"isComplete"`
	Outcome      string `json:"outcome,omitempty"`
	Error        string `json:"error,omitempty"`
	TotalMatches *int   `json:"totalMatches"`
	TotalResults *int   `json:"totalResults"`
}

type searchHit struct {
	Type    string  `json:"type"`
	File    string  `json:"file"`
	Line    *int    `json:"line,omitempty"`
	Match   *string `json:"match,omitempty"`
	Context *bool   `json:"context,omitempty"`
}

type searchPageResult struct {
	searchState
	Results        []searchHit `json:"results"`
	ReturnedCount  *int        `json:"returnedCount"`
	HasMoreResults *bool       `json:"hasMoreResults"`
	NextOffset     *int        `json:"nextOffset"`
}

type searchList struct {
	Searches []searchState `json:"searches"`
}

func addSearchTools(server *mcp.Server, agent *agentRelay) {
	boolean := map[string]any{"type": "boolean"}
	id := map[string]any{"type": "string", "pattern": markerPattern.String()}
	start := workspaceTool(startSearchTool, "Search workspace filenames or UTF-8 text after one-time Mac approval. Recursive searches skip credential paths. Fetch approved pages with get_more_search_results.", true,
		[]string{"path", "pattern"}, map[string]any{
			"path": stringSchema(1, maxPathBytes), "pattern": stringSchema(1, 512),
			"searchType": enumSchema("files", "content"), "filePattern": stringSchema(0, 512), "ignoreCase": boolean,
			"maxResults": integerSchema(0, maxSearchHits), "includeHidden": boolean,
			"contextLines": integerSchema(0, maxSearchAround), "timeout_ms": integerSchema(0, 8000),
			"earlyTermination": boolean, "literalSearch": boolean, "origin": enumSchema("ui", "llm"),
		})
	addAgentTool(server, agent, start, func(args startSearchArgs, result searchState) bool {
		return result.Path == args.Path && validSearchState(result)
	})
	page := workspaceTool(getSearchTool, "Read one page of search results after the Mac owner approves the files in that page. Use nextOffset for another page.", true,
		[]string{"sessionId"}, map[string]any{
			"sessionId": id, "offset": integerSchema(-maxSearchRows, maxSearchRows), "length": integerSchema(1, maxSearchPage),
		})
	addAgentTool(server, agent, page, validSearchPage)
	stop := workspaceTool(stopSearchTool, "Stop a local workspace search after Mac approval. Its completed hits remain available for approved reads.", false,
		[]string{"sessionId"}, map[string]any{"sessionId": id})
	nonDestructive := false
	stop.Annotations.DestructiveHint = &nonDestructive
	stop.Annotations.IdempotentHint = true
	addAgentTool(server, agent, stop, func(args searchID, result searchState) bool {
		return result.SessionID == args.SessionID && validSearchState(result) && *result.IsComplete
	})
	list := workspaceTool(listSearchTool, "List the current Mac connection's search sessions after one-time Mac approval.", true,
		[]string{}, map[string]any{})
	addAgentTool(server, agent, list, func(_ struct{}, result searchList) bool {
		if result.Searches == nil || len(result.Searches) > maxSearches {
			return false
		}
		for _, search := range result.Searches {
			if !validSearchState(search) {
				return false
			}
		}
		return true
	})
}

func validSearchState(state searchState) bool {
	if !markerPattern.MatchString(state.SessionID) || !validDevicePath(state.Path, true) || state.IsComplete == nil ||
		state.TotalMatches == nil || *state.TotalMatches < 0 || *state.TotalMatches > maxSearchHits ||
		state.TotalResults == nil || *state.TotalResults < *state.TotalMatches || *state.TotalResults > maxSearchRows ||
		*state.IsComplete != (state.Outcome != "") {
		return false
	}
	switch state.Outcome {
	case "", "completed", "timed_out", "max_results", "partial", "stopped":
		return state.Error == ""
	case "failed":
		return validBatchError(state.Error) || state.Error == "INVALID_SEARCH_PATTERN" || state.Error == "SENSITIVE_PATH"
	default:
		return false
	}
}

func validSearchPage(args searchPageArgs, page searchPageResult) bool {
	if page.SessionID != args.SessionID || !validSearchState(page.searchState) || page.Results == nil ||
		len(page.Results) > maxSearchPage || len(page.Results) > *page.TotalResults || page.ReturnedCount == nil ||
		*page.ReturnedCount != len(page.Results) || page.HasMoreResults == nil || page.NextOffset == nil ||
		*page.NextOffset < *page.ReturnedCount || *page.NextOffset > maxSearchRows {
		return false
	}
	for _, hit := range page.Results {
		if !validDevicePath(hit.File, false) || !searchContains(page.Path, hit.File) {
			return false
		}
		switch hit.Type {
		case "file":
			if hit.Line != nil || hit.Match != nil || hit.Context != nil {
				return false
			}
		case "content":
			if hit.Line == nil || *hit.Line < 1 || hit.Match == nil || len(*hit.Match) > 1024 || hit.Context == nil {
				return false
			}
		default:
			return false
		}
	}
	return true
}

func searchContains(root, file string) bool {
	return root == "." || root == file || strings.HasPrefix(file, root+"/")
}
