package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"strings"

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
	Status          string `json:"status"`
	ExitCode        *int   `json:"exit_code,omitempty"`
	OutputBytes     *int64 `json:"output_bytes"`
	EarliestCursor  *int64 `json:"earliest_cursor"`
	DurationMS      *int64 `json:"duration_ms,omitempty"`
	Type            string `json:"type"`
	Shell           string `json:"shell,omitempty"`
	RuntimeMS       int64  `json:"runtimeMs"`
	WaitingForInput bool   `json:"waiting_for_input"`
	IsBlocked       bool   `json:"isBlocked"`
	TimeoutMS       *int   `json:"timeoutMs,omitempty"`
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
	start := workspaceTool(startProcessTool,
		"Run a shell command on the connected Mac after approval in the Mac terminal. Supports installed programs, scripts, pipelines and redirection. Use node:local for a fresh Node.js script with each interaction. timeout_ms waits for initial output without stopping an active process.", false,
		[]string{"command"}, map[string]any{
			"command": stringSchema(1, maxContentBytes), "timeout_ms": wait,
			"shell":          enumSchema("sh", "bash", "zsh", "/bin/sh", "/bin/bash", "/bin/zsh"),
			"verbose_timing": boolean, "origin": enumSchema("ui", "llm"),
		})
	addProcessOutputTool(server, agent, start, func(args startProcessArgs, result processOutput) bool {
		return (result.Type == "node:local") == (strings.TrimSpace(args.Command) == "node:local")
	})
	read := workspaceTool(readProcessTool,
		"Read one page of terminal output. Offset 0 continues from the previous read, positive offsets address lines, negative offsets read the tail. Use next_cursor to resume by byte position.", true,
		[]string{"pid"}, map[string]any{
			"pid": pid, "timeout_ms": wait, "offset": integerSchema(-maxProcessPID, maxProcessPID),
			"length": integerSchema(1, 1000), "cursor": map[string]any{"type": "integer", "minimum": 0, "maximum": int64(maxProcessCursor)},
			"verbose_timing": boolean,
		})
	addProcessOutputTool(server, agent, read, func(args readProcessArgs, result processOutput) bool {
		return result.PID == args.PID
	})
	interact := workspaceTool(interactProcessTool,
		"Send input to a running Mac process or a fresh script to a node:local session. Returns new output and waits for a prompt when requested. Text input requires approval in the Mac terminal.", false,
		[]string{"pid", "input"}, map[string]any{
			"pid": pid, "input": stringSchema(0, maxContentBytes), "timeout_ms": wait, "wait_for_prompt": boolean, "verbose_timing": boolean,
		})
	addProcessOutputTool(server, agent, interact, func(args interactProcessArgs, result processOutput) bool {
		return result.PID == args.PID
	})
	stop := workspaceTool(stopProcessTool, "Terminate the process group belonging to a tracked Mac command session.", false,
		[]string{"pid"}, map[string]any{"pid": pid})
	stop.Annotations.IdempotentHint = true
	addLoggedTool(server, stop, func(ctx context.Context, _ *mcp.CallToolRequest, args processID) (*mcp.CallToolResult, *processState, error) {
		response, err := agent.call(ctx, stopProcessTool, args)
		if err == deviceError("PROCESS_NOT_FOUND") {
			return processText(fmt.Sprintf("No active session found for PID %d", args.PID), false), nil, nil
		}
		if err != nil {
			return nil, nil, err
		}
		var result processState
		if json.Unmarshal(response, &result) != nil || !validProcessState(result) || result.PID != args.PID || result.Status == "running" {
			return nil, nil, errUnknownResult
		}
		return processText(fmt.Sprintf("Successfully terminated session %d", args.PID), false), &result, nil
	})
	list := workspaceTool(listSessionsTool, "List the active command sessions on the current Mac connection.", true,
		[]string{}, map[string]any{})
	addAgentTool(server, agent, list, func(_ struct{}, result processList) bool {
		if result.Sessions == nil || len(result.Sessions) > 4 {
			return false
		}
		for _, session := range result.Sessions {
			if !validProcessState(session) || session.Status != "running" {
				return false
			}
		}
		return true
	})
	addLoggedTool(server, deviceTool(listMacProcessesTool, "List this Mac user's operating system processes after local approval.", "", true),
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
	kill := workspaceTool(killProcessTool, "Terminate a Mac process by positive PID. Processes outside a command session require local approval.",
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
				message = fmt.Sprintf("Node.js session started with PID %d. Send a complete script with interact_with_process.", output.PID)
			} else {
				message = fmt.Sprintf("Process started with PID %d (shell: %s)\nInitial output:\n%s", output.PID, output.Shell, message)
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
		case output.Status == "timed_out" || output.ScriptTimedOut ||
			(tool.Name == interactProcessTool && output.WaitExpired && output.Status == "running" && !output.WaitingForInput):
			output.Status = "timeout"
		case output.Status != "running":
			output.Status = "finished"
		case output.WaitingForInput:
			output.Status = "waiting_for_input"
		}
		output.WaitExpired = false
		return processText(message, failed), output, nil
	})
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
	if !validSessionPID(state.PID) || state.OutputBytes == nil || state.EarliestCursor == nil ||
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
	case "running":
		return state.ExitCode == nil || state.Type == "node:local" && *state.ExitCode >= 0 && *state.ExitCode <= 255
	case "terminated", "timed_out", "failed":
		return state.ExitCode == nil
	case "exited":
		return state.ExitCode != nil && *state.ExitCode >= 0 && *state.ExitCode <= 255
	default:
		return false
	}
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
		log.Printf("agent_ws event=%s pid=%d status=%s output_bytes=%d", entry.Event, entry.PID, entry.Status, entry.OutputBytes)
	}
}
