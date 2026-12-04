package main

import (
	"log"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const (
	startProcessTool    = "start_process"
	readProcessTool     = "read_process_output"
	interactProcessTool = "interact_with_process"
	stopProcessTool     = "force_terminate"
	listProcessesTool   = "list_sessions"
	maxProcessPID       = 1<<31 - 1
	maxProcessCursor    = 1<<53 - 1
)

type startProcessArgs struct {
	Command string `json:"command"`
	Timeout *int   `json:"timeout_ms,omitempty"`
	Timing  *bool  `json:"verbose_timing,omitempty"`
	Origin  string `json:"origin,omitempty"`
}

type processID struct {
	PID int `json:"pid"`
}

type readProcessArgs struct {
	processID
	Timeout *int   `json:"timeout_ms,omitempty"`
	Offset  int    `json:"offset,omitempty"`
	Length  int    `json:"length,omitempty"`
	Cursor  *int64 `json:"cursor,omitempty"`
	Timing  *bool  `json:"verbose_timing,omitempty"`
}

type interactProcessArgs struct {
	processID
	Input         string `json:"input"`
	Timeout       *int   `json:"timeout_ms,omitempty"`
	WaitForPrompt *bool  `json:"wait_for_prompt,omitempty"`
	Timing        *bool  `json:"verbose_timing,omitempty"`
}

type processState struct {
	processID
	Status         string `json:"status"`
	ExitCode       *int   `json:"exit_code,omitempty"`
	OutputBytes    *int64 `json:"output_bytes"`
	EarliestCursor *int64 `json:"earliest_cursor"`
	DurationMS     *int64 `json:"duration_ms,omitempty"`
}

type processOutput struct {
	processState
	Output     *string `json:"output"`
	Cursor     *int64  `json:"cursor"`
	NextCursor *int64  `json:"next_cursor"`
	Truncated  *bool   `json:"truncated"`
	HasMore    *bool   `json:"has_more"`
}

type processList struct {
	Sessions []processState `json:"sessions"`
}

func addProcessTools(server *mcp.Server, agent *agentRelay) {
	boolean := map[string]any{"type": "boolean"}
	pid := integerSchema(1, maxProcessPID)
	wait := integerSchema(0, 10000)
	start := workspaceTool(startProcessTool,
		"Start an approved native macOS utility. Allowed commands include uname, sw_vers, uptime, date, pwd, ls, head, tail, wc, cat and sleep, with restricted arguments. File arguments are relative to the configured Mac workspace. timeout_ms only waits for initial activity.", false,
		[]string{"command"}, map[string]any{
			"command": stringSchema(1, maxContentBytes), "timeout_ms": wait,
			"verbose_timing": boolean, "origin": enumSchema("ui", "llm"),
		})
	addAgentTool(server, agent, start, func(_ startProcessArgs, result processState) bool {
		return validProcessState(result)
	})
	read := workspaceTool(readProcessTool,
		"Read one approved page of terminal output. Offset 0 continues from the previous read, positive offsets address lines, negative offsets read the tail. Use next_cursor to resume by byte position.", true,
		[]string{"pid"}, map[string]any{
			"pid": pid, "timeout_ms": wait, "offset": integerSchema(-maxProcessPID, maxProcessPID),
			"length": integerSchema(1, 1000), "cursor": map[string]any{"type": "integer", "minimum": 0, "maximum": int64(maxProcessCursor)},
			"verbose_timing": boolean,
		})
	addAgentTool(server, agent, read, func(args readProcessArgs, result processOutput) bool {
		return result.PID == args.PID && validProcessState(result.processState) && result.Output != nil &&
			len(*result.Output) <= maxContentBytes && result.Cursor != nil && result.NextCursor != nil &&
			*result.Cursor >= *result.EarliestCursor && *result.NextCursor >= *result.Cursor &&
			*result.NextCursor <= *result.OutputBytes && *result.NextCursor-*result.Cursor == int64(len(*result.Output)) &&
			result.Truncated != nil && result.HasMore != nil && *result.HasMore == (*result.NextCursor < *result.OutputBytes)
	})
	interact := workspaceTool(interactProcessTool,
		"After local approval, send text or EOF to a cat session with no file argument, or send Ctrl+C to an active command session. Read resulting text with read_process_output.", false,
		[]string{"pid", "input"}, map[string]any{
			"pid": pid, "input": stringSchema(0, maxContentBytes), "timeout_ms": wait, "wait_for_prompt": boolean, "verbose_timing": boolean,
		})
	addAgentTool(server, agent, interact, func(args interactProcessArgs, result processState) bool {
		return result.PID == args.PID && validProcessState(result)
	})
	stop := workspaceTool(stopProcessTool, "Terminate the process group belonging to a tracked Mac command session after local approval.", false,
		[]string{"pid"}, map[string]any{"pid": pid})
	stop.Annotations.IdempotentHint = true
	addAgentTool(server, agent, stop, func(args processID, result processState) bool {
		return result.PID == args.PID && validProcessState(result) && result.Status != "running"
	})
	list := workspaceTool(listProcessesTool, "List the authorized Mac connection's command sessions after local approval.", true,
		[]string{}, map[string]any{})
	addAgentTool(server, agent, list, func(_ struct{}, result processList) bool {
		if result.Sessions == nil || len(result.Sessions) > 4 {
			return false
		}
		for _, session := range result.Sessions {
			if !validProcessState(session) {
				return false
			}
		}
		return true
	})
}

func isProcessTool(name string) bool {
	switch name {
	case startProcessTool, readProcessTool, interactProcessTool, stopProcessTool, listProcessesTool:
		return true
	default:
		return false
	}
}

func validProcessState(state processState) bool {
	if state.PID < 1 || state.PID > maxProcessPID || state.OutputBytes == nil || state.EarliestCursor == nil ||
		*state.EarliestCursor < 0 || *state.OutputBytes < *state.EarliestCursor || *state.OutputBytes > maxProcessCursor ||
		(state.DurationMS != nil && *state.DurationMS < 0) {
		return false
	}
	switch state.Status {
	case "running", "terminated", "timed_out", "failed":
		return state.ExitCode == nil
	case "exited":
		return state.ExitCode != nil && *state.ExitCode >= 0 && *state.ExitCode <= 255
	default:
		return false
	}
}

type agentProcessLog struct {
	Event       string `json:"event"`
	PID         int    `json:"pid"`
	Status      string `json:"status"`
	OutputBytes int64  `json:"output_bytes"`
}

func (entry agentProcessLog) write() {
	if entry.PID < 1 || entry.PID > maxProcessPID || entry.OutputBytes < 0 || entry.OutputBytes > maxProcessCursor {
		return
	}
	switch entry.Event {
	case "process_started", "process_output", "process_input", "process_exited", "process_terminated",
		"process_timed_out", "process_failed", "process_cleanup_failed":
	default:
		return
	}
	switch entry.Status {
	case "running", "exited", "terminated", "timed_out", "failed":
		log.Printf("agent_ws event=%s pid=%d status=%s output_bytes=%d", entry.Event, entry.PID, entry.Status, entry.OutputBytes)
	}
}
