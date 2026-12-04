package main

import (
	"bytes"
	"context"
	"encoding/json"
	"image/jpeg"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const (
	desktopSnapshotTool = "desktop_snapshot"
	desktopClickTool    = "desktop_click"
	maxDesktopImage     = 192 << 10
)

type desktopControl struct {
	ID     string `json:"id"`
	Label  string `json:"label"`
	Role   string `json:"role"`
	X      int    `json:"x"`
	Y      int    `json:"y"`
	Width  int    `json:"width"`
	Height int    `json:"height"`
}

type desktopSnapshotInfo struct {
	SnapshotID string           `json:"snapshot_id"`
	ExpiresAt  int64            `json:"expires_at"`
	Width      int              `json:"width"`
	Height     int              `json:"height"`
	Controls   []desktopControl `json:"controls"`
}

type desktopSnapshot struct {
	desktopSnapshotInfo
	Image []byte `json:"image"`
}

type desktopClickArgs struct {
	SnapshotID string `json:"snapshot_id"`
	ControlID  string `json:"control_id"`
}

type desktopClickResult struct {
	Status string `json:"status"`
}

func addDesktopTools(server *mcp.Server, agent *agentRelay) {
	snapshot := deviceTool(desktopSnapshotTool,
		"Capture the Mac owner's permitted frontmost window after one-time approval in the Mac terminal. Returns a short-lived list of clickable controls.", "", true)
	addLoggedTool(server, snapshot, func(ctx context.Context, _ *mcp.CallToolRequest, args struct{}) (*mcp.CallToolResult, desktopSnapshotInfo, error) {
		var frame desktopSnapshot
		reply, err := agent.call(ctx, desktopSnapshotTool, args)
		if err != nil {
			return nil, desktopSnapshotInfo{}, err
		}
		if err := json.Unmarshal(reply, &frame); err != nil || !frame.valid() {
			return nil, desktopSnapshotInfo{}, errDeviceResult
		}
		info, err := json.Marshal(frame.desktopSnapshotInfo)
		if err != nil {
			return nil, desktopSnapshotInfo{}, err
		}
		return &mcp.CallToolResult{
			Content: []mcp.Content{
				&mcp.ImageContent{Data: frame.Image, MIMEType: "image/jpeg"},
				&mcp.TextContent{Text: string(info)},
			},
		}, frame.desktopSnapshotInfo, nil
	})

	click := deviceTool(desktopClickTool,
		"Press a control from a recent snapshot after one-time approval in the Mac terminal. Take another snapshot to confirm the outcome.", "", false)
	click.InputSchema = map[string]any{
		"type":                 "object",
		"additionalProperties": false,
		"required":             []string{"snapshot_id", "control_id"},
		"properties": map[string]any{
			"snapshot_id": map[string]any{"type": "string", "pattern": markerPattern.String()},
			"control_id":  map[string]any{"type": "string", "pattern": markerPattern.String()},
		},
	}
	addAgentTool(server, agent, click, func(_ desktopClickArgs, result desktopClickResult) bool {
		return result.Status == "ok"
	})
}

func (frame desktopSnapshot) valid() bool {
	if !markerPattern.MatchString(frame.SnapshotID) || frame.ExpiresAt <= 0 ||
		frame.Width <= 0 || frame.Width > 1280 || frame.Height <= 0 || frame.Height > 960 ||
		len(frame.Image) == 0 || len(frame.Image) > maxDesktopImage ||
		frame.Controls == nil || len(frame.Controls) > 32 {
		return false
	}
	seen := make(map[string]bool, len(frame.Controls))
	for _, control := range frame.Controls {
		if !markerPattern.MatchString(control.ID) || seen[control.ID] ||
			control.Label == "" || len(control.Label) > 320 || strings.ContainsRune(control.Label, 0) ||
			control.X < 0 || control.Y < 0 || control.Width < 1 || control.Height < 1 ||
			control.Width > frame.Width-control.X || control.Height > frame.Height-control.Y {
			return false
		}
		switch control.Role {
		case "AXButton", "AXCheckBox", "AXRadioButton":
		default:
			return false
		}
		seen[control.ID] = true
	}
	cfg, err := jpeg.DecodeConfig(bytes.NewReader(frame.Image))
	if err != nil || cfg.Width != frame.Width || cfg.Height != frame.Height {
		return false
	}
	_, err = jpeg.Decode(bytes.NewReader(frame.Image))
	return err == nil
}

func isDeviceAction(tool string) bool {
	switch tool {
	case startProcessTool, interactProcessTool, stopProcessTool, desktopClickTool,
		writeFileTool, editBlockTool, moveFileTool, createDirectoryTool, workspaceSaveTool:
		return true
	default:
		return false
	}
}
