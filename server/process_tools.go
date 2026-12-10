package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"strings"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const (
	startProcessTool     = "start_process"
	readProcessTool      = "read_process_output"
	interactProcessTool  = "interact_with_process"
	stopProcessTool      = "force_terminate"
	listSessionsTool     = "list_sessions"
	listMacProcessesTool = "list_processes"
	killProcessTool      = "kill_process"
	maxProcessPID        = 1<<31 - 1
	maxProcessCursor     = 1<<53 - 1
)

type startProcessArgs struct {
	Command string `json:"command"`
	Timeout *int   `json:"timeout_ms,omitempty"`
	Shell   string `json:"shell,omitempty"`
	Timing  *bool  `json:"verbose_timing,omitempty"`
	Origin  string `json:"origin,omitempty"`
}

type processID struct {
	PID int `json:"pid"`
}

type processSelector struct {
	PID    int    `json:"pid,omitempty"`
	TaskID string `json:"task_id,omitempty"`
}

type readProcessArgs struct {
	processSelector
	Timeout *int   `json:"timeout_ms,omitempty"`
	Offset  int    `json:"offset,omitempty"`
	Length  int    `json:"length,omitempty"`
	Cursor  *int64 `json:"cursor,omitempty"`
	Timing  *bool  `json:"verbose_timing,omitempty"`
}

type interactProcessArgs struct {
	processSelector
	Input         string `json:"input"`
	Timeout       *int   `json:"timeout_ms,omitempty"`
	WaitForPrompt *bool  `json:"wait_for_prompt,omitempty"`
	Timing        *bool  `json:"verbose_timing,omitempty"`
}

type processState struct {
	processID
	TaskID          string     `json:"task_id,omitempty"`
	StartedAt       *time.Time `json:"started_at,omitempty"`
	EndedAt         *time.Time `json:"ended_at,omitempty"`
	Status          string     `json:"status"`
	ExitCode        *int       `json:"exit_code,omitempty"`
	OutputBytes     *int64     `json:"output_bytes"`
	EarliestCursor  *int64     `json:"earliest_cursor"`
	DurationMS      *int64     `json:"duration_ms,omitempty"`
	Type            string     `json:"type"`
	Shell           string     `json:"shell,omitempty"`
	RuntimeMS       int64      `json:"runtimeMs"`
	WaitingForInput bool       `json:"waiting_for_input"`
	IsBlocked       bool       `json:"isBlocked"`
	TimeoutMS       *int       `json:"timeoutMs,omitempty"`
}

type processOutput struct {
	processState
	Output         *string `json:"output"`
	Cursor         *int64  `json:"cursor"`
	NextCursor     *int64  `json:"next_cursor"`
	Truncated      *bool   `json:"truncated"`
	HasMore        *bool   `json:"has_more"`
	ShownLines     int     `json:"shownLines"`
	TotalLines     int     `json:"totalLines"`
	WaitCapped     bool    `json:"waitCapped"`
	WaitExpired    bool    `json:"waitExpired,omitempty"`
	WaitLimit      *int    `json:"waitLimitMs,omitempty"`
	ScriptTimedOut bool    `json:"script_timed_out,omitempty"`
}

type processList struct {
	Sessions []processState `json:"sessions"`
}

type listSessionArgs struct {
	IncludeFinished *bool `json:"include_finished,omitempty"`
	Limit           int   `json:"limit,omitempty"`
}

type macProcessList struct {
	Processes []struct {
		PID     int    `json:"pid"`
		Command string `json:"command"`
		CPU     string `json:"cpu"`
		Memory  string `json:"memory"`
	} `json:"processes"`
	Truncated bool `json:"truncated"`
}

func addProcessTools(server *mcp.Server, agent *agentRelay) {
	boolean := map[string]any{"type": "boolean"}
	pid := integerSchema(-maxProcessPID, maxProcessPID)
	wait := integerSchema(0, maxProcessPID)
	trackedTool := func(name, description string, readOnly bool, required []string, properties map[string]any) *mcp.Tool {
		properties["pid"] = pid
		properties["task_id"] = map[string]any{"type": "string", "pattern": markerPattern.String()}
		tool := workspaceTool(name, description, readOnly, required, properties)
		tool.InputSchema.(map[string]any)["oneOf"] = []map[string]any{
			{"required": []string{"task_id"}}, {"required": []string{"pid"}},
		}
		return tool
	}
	start := workspaceTool(startProcessTool,
		"Run a shell command on the Mac and return a persistent task_id. The task continues across device disconnects and CLI restarts. Use node:local for a fresh Node.js script with each interaction. timeout_ms only waits for initial output.", false,
		[]string{"command"}, map[string]any{
			"command": stringSchema(1, maxContentBytes), "timeout_ms": wait,
			"shell":          enumSchema("sh", "bash", "zsh", "/bin/sh", "/bin/bash", "/bin/zsh"),
			"verbose_timing": boolean, "origin": enumSchema("ui", "llm"),
		})
	addProcessOutputTool(server, agent, start, func(args startProcessArgs, result processOutput) bool {
		return (result.Type == "node:local") == (strings.TrimSpace(args.Command) == "node:local")
	})
	read := trackedTool(readProcessTool,
		"Read persisted terminal output by task_id or legacy pid. Offset 0 continues from the previous read, positive offsets address lines, negative offsets read the tail. Use cursor: 0 to start over or next_cursor to resume by byte position.", true,
		[]string{}, map[string]any{
			"timeout_ms": wait, "offset": integerSchema(-maxProcessPID, maxProcessPID),
			"length": integerSchema(1, 1000), "cursor": map[string]any{"type": "integer", "minimum": 0, "maximum": int64(maxProcessCursor)},
			"verbose_timing": boolean,
		})
	addProcessOutputTool(server, agent, read, func(args readProcessArgs, result processOutput) bool {
		return matchesProcess(args.processSelector, result.processState)
	})
	interact := trackedTool(interactProcessTool,
		"Send input to a running task by task_id or legacy pid, including a fresh script in a node:local session. Returns new output and waits for the process prompt when requested.", false,
		[]string{"input"}, map[string]any{
			"input": stringSchema(0, maxContentBytes), "timeout_ms": wait, "wait_for_prompt": boolean, "verbose_timing": boolean,
		})
	addProcessOutputTool(server, agent, interact, func(args interactProcessArgs, result processOutput) bool {
		return matchesProcess(args.processSelector, result.processState)
	})
	stop := trackedTool(stopProcessTool, "Terminate the process group of a Mac task by task_id or legacy pid.", false,
		[]string{}, map[string]any{})
	stop.Annotations.IdempotentHint = true
	addLoggedTool(server, stop, func(ctx context.Context, _ *mcp.CallToolRequest, args processSelector) (*mcp.CallToolResult, *processState, error) {
		response, err := agent.call(ctx, stopProcessTool, args)
		if err == deviceError("PROCESS_NOT_FOUND") {
			return processText("No active task found for the given identifier.", false), nil, nil
		}
		if err != nil {
			return nil, nil, err
		}
		var result processState
		if json.Unmarshal(response, &result) != nil || !validProcessState(result) || !matchesProcess(args, result) ||
			result.Status == "running" || result.Status == "starting" {
			return nil, nil, errUnknownResult
		}
		result.Status = publicProcessStatus(result.Status)
		return processText(fmt.Sprintf("Task %s status: %s", result.TaskID, result.Status), false), &result, nil
	})
	list := workspaceTool(listSessionsTool, "Find running and recently finished Mac tasks, including tasks from previous connections. Use the returned task_id to read output or manage a task.", true,
		[]string{}, map[string]any{"include_finished": map[string]any{"type": "boolean", "default": true}, "limit": integerSchema(1, 50)})
	addLoggedTool(server, list, func(ctx context.Context, _ *mcp.CallToolRequest, args listSessionArgs) (*mcp.CallToolResult, processList, error) {
		var result processList
		if args.IncludeFinished == nil {
			all := true
			args.IncludeFinished = &all
		}
		response, err := agent.call(ctx, listSessionsTool, args)
		if err != nil {
			return nil, result, err
		}
		if json.Unmarshal(response, &result) != nil || result.Sessions == nil || len(result.Sessions) > 50 {
			return nil, result, errDeviceResult
		}
		for index := range result.Sessions {
			session := &result.Sessions[index]
			if !validProcessState(*session) {
				return nil, result, errDeviceResult
			}
			session.Status = publicProcessStatus(session.Status)
		}
		return nil, result, nil
	})
	addLoggedTool(server, deviceTool(listMacProcessesTool, "List this Mac user's operating system processes.", "", true),
		func(ctx context.Context, _ *mcp.CallToolRequest, _ struct{}) (*mcp.CallToolResult, macProcessList, error) {
			var result macProcessList
			response, err := agent.call(ctx, listMacProcessesTool, struct{}{})
			if err != nil {
				return nil, result, err
			}
			if json.Unmarshal(response, &result) != nil || result.Processes == nil {
				return nil, result, errDeviceResult
			}
			var message strings.Builder
			for _, row := range result.Processes {
				if row.PID < 1 || row.PID > maxProcessPID {
					return nil, result, errDeviceResult
				}
				fmt.Fprintf(&message, "PID: %d, Command: %s, CPU: %s, Memory: %s\n", row.PID, row.Command, row.CPU, row.Memory)
			}
			if result.Truncated {
				message.WriteString("Process list truncated.\n")
			}
			return processText(message.String(), false), result, nil
		})
	kill := workspaceTool(killProcessTool, "Terminate a process owned by this Mac user by positive PID. The Mac CLI, its ancestors and system processes are protected.",
		false, []string{"pid"}, map[string]any{"pid": integerSchema(1, maxProcessPID)})
	addLoggedTool(server, kill, func(ctx context.Context, _ *mcp.CallToolRequest, args processID) (*mcp.CallToolResult, processID, error) {
		var result processID
		response, err := agent.call(ctx, killProcessTool, args)
		if err != nil {
			return nil, result, err
		}
		if json.Unmarshal(response, &result) != nil || result.PID != args.PID {
			return nil, result, errUnknownResult
		}
		return processText(fmt.Sprintf("Successfully terminated process %d", result.PID), false), result, nil
	})
}

func processText(message string, failed bool) *mcp.CallToolResult {
	return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: message}}, IsError: failed}
}

func addProcessOutputTool[Args any](server *mcp.Server, agent *agentRelay, tool *mcp.Tool, valid func(Args, processOutput) bool) {
	addLoggedTool(server, tool, func(ctx context.Context, _ *mcp.CallToolRequest, args Args) (*mcp.CallToolResult, processOutput, error) {
		var output processOutput
		response, err := agent.call(ctx, tool.Name, args)
		if err != nil {
			return nil, output, err
		}
		if json.Unmarshal(response, &output) != nil || !validProcessOutput(output) || !valid(args, output) {
			if isDeviceAction(tool.Name) {
				return nil, output, errUnknownResult
			}
			return nil, output, errDeviceResult
		}
		message := *output.Output
		if tool.Name == startProcessTool {
			if output.Type == "node:local" {
				message = fmt.Sprintf("Node.js task %s started with PID %d. Send a complete script with interact_with_process.", output.TaskID, output.PID)
			} else {
				message = fmt.Sprintf("Task %s started with PID %d (shell: %s)\nInitial output:\n%s", output.TaskID, output.PID, output.Shell, message)
			}
		} else if message == "" {
			message = "(No output in requested range)"
		}
		if output.ExitCode != nil {
			message += fmt.Sprintf("\nProcess completed with exit code %d", *output.ExitCode)
		}
		if output.WaitingForInput && output.Type == "process" {
			message += "\nProcess is waiting for input. Use interact_with_process to respond."
		} else if output.Status == "running" && output.Type == "process" && tool.Name == startProcessTool {
			message += "\nProcess is running. Use read_process_output for more output."
		}
		if output.WaitLimit != nil {
			message += fmt.Sprintf("\nWait capped at %dms. Use read_process_output for more output.", *output.WaitLimit)
		}
		if output.DurationMS != nil {
			message += fmt.Sprintf("\nTiming: %dms", *output.DurationMS)
		}
		failed := output.Type == "node:local" && (output.ScriptTimedOut || output.ExitCode != nil && *output.ExitCode != 0)
		if output.ScriptTimedOut {
			message += "\nNode.js script timed out."
		}
		switch {
		case output.ScriptTimedOut ||
			(tool.Name == interactProcessTool && output.WaitExpired && output.Status == "running" && !output.WaitingForInput):
			output.Status = "timeout"
		case output.WaitingForInput:
			output.Status = "waiting_for_input"
		default:
			output.Status = publicProcessStatus(output.Status)
		}
		output.WaitExpired = false
		return processText(message, failed), output, nil
	})
}

func publicProcessStatus(status string) string {
	switch status {
	case "exited":
		return "finished"
	case "timed_out":
		return "timeout"
	default:
		return status
	}
}

func isProcessTool(name string) bool {
	switch name {
	case startProcessTool, readProcessTool, interactProcessTool, stopProcessTool, listSessionsTool, listMacProcessesTool, killProcessTool:
		return true
	default:
		return false
	}
}

func validProcessState(state processState) bool {
	if !markerPattern.MatchString(state.TaskID) || state.StartedAt == nil || state.StartedAt.IsZero() ||
		(!validSessionPID(state.PID) && (state.PID != 0 || (state.Status != "starting" && state.Status != "failed"))) ||
		state.OutputBytes == nil || state.EarliestCursor == nil ||
		*state.EarliestCursor < 0 || *state.OutputBytes < *state.EarliestCursor || *state.OutputBytes > maxProcessCursor ||
		(state.DurationMS != nil && *state.DurationMS < 0) || state.RuntimeMS < 0 {
		return false
	}
	if state.PID < 0 {
		if state.Type != "node:local" || state.Shell != "" {
			return false
		}
	} else if state.Type != "process" || (state.Shell != "/bin/sh" && state.Shell != "/bin/bash" && state.Shell != "/bin/zsh") {
		return false
	}
	switch state.Status {
	case "starting":
		return state.ExitCode == nil && state.EndedAt == nil
	case "running":
		return state.EndedAt == nil && (state.ExitCode == nil || state.Type == "node:local" && validExitCode(state.ExitCode))
	case "terminated", "timed_out", "failed":
		return state.EndedAt != nil && (state.ExitCode == nil || validExitCode(state.ExitCode))
	case "exited":
		return state.EndedAt != nil && validExitCode(state.ExitCode)
	default:
		return false
	}
}

func validExitCode(code *int) bool {
	return code != nil && *code >= 0 && *code <= 255
}

func matchesProcess(selector processSelector, state processState) bool {
	if selector.TaskID != "" {
		return selector.TaskID == state.TaskID
	}
	return selector.PID == state.PID
}

func validSessionPID(pid int) bool {
	return (pid >= 1 && pid <= maxProcessPID) || (pid >= -maxProcessPID && pid <= -1000)
}

func validProcessOutput(output processOutput) bool {
	return validProcessState(output.processState) && output.Output != nil &&
		len(*output.Output) <= maxContentBytes && output.Cursor != nil && output.NextCursor != nil &&
		*output.Cursor >= *output.EarliestCursor && *output.NextCursor >= *output.Cursor &&
		*output.NextCursor <= *output.OutputBytes && *output.NextCursor-*output.Cursor == int64(len(*output.Output)) &&
		output.Truncated != nil && output.HasMore != nil && *output.HasMore == (*output.NextCursor < *output.OutputBytes) &&
		output.ShownLines >= 0 && output.ShownLines <= output.TotalLines &&
		output.WaitCapped == (output.WaitLimit != nil) && (output.WaitLimit == nil || (*output.WaitLimit > 0 && *output.WaitLimit <= 50000))
}

type agentProcessLog struct {
	Event       string `json:"event"`
	PID         int    `json:"pid"`
	Status      string `json:"status"`
	OutputBytes int64  `json:"output_bytes"`
	TaskID      string `json:"task_id,omitempty"`
}

func (entry agentProcessLog) write() {
	if !validSessionPID(entry.PID) || entry.OutputBytes < 0 || entry.OutputBytes > maxProcessCursor {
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
		if entry.TaskID == "" || markerPattern.MatchString(entry.TaskID) {
			log.Printf("agent_ws event=%s pid=%d task_id=%s status=%s output_bytes=%d", entry.Event, entry.PID, entry.TaskID, entry.Status, entry.OutputBytes)
		}
	}
}
