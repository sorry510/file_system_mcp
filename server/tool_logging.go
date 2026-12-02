package main

import (
	"context"
	"crypto/rand"
	"errors"
	"log"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type callIDKey struct{}

func callID(ctx context.Context) string {
	if id, ok := ctx.Value(callIDKey{}).(string); ok {
		return id
	}
	return rand.Text()
}

func addLoggedTool[In, Out any](server *mcp.Server, tool *mcp.Tool, handler mcp.ToolHandlerFor[In, Out]) {
	mcp.AddTool(server, tool, func(ctx context.Context, request *mcp.CallToolRequest, input In) (*mcp.CallToolResult, Out, error) {
		id := callID(ctx)
		start := time.Now()
		ctx = context.WithValue(ctx, callIDKey{}, id)
		result, output, err := handler(ctx, request, input)
		log.Printf("tool_call id=%s tool=%s status=%s duration_ms=%d", id, tool.Name,
			toolStatus(result, err), time.Since(start).Milliseconds())
		return result, output, err
	})
}

func toolStatus(result *mcp.CallToolResult, err error) string {
	var deviceFailure deviceError
	switch {
	case errors.Is(err, context.Canceled):
		return "CANCELED"
	case errors.Is(err, context.DeadlineExceeded):
		return "DEADLINE_EXCEEDED"
	case errors.As(err, &deviceFailure):
		return string(deviceFailure)
	case err != nil || (result != nil && result.IsError):
		return "ERROR"
	default:
		return "OK"
	}
}
