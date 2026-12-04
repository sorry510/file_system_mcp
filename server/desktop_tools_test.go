package main

import (
	"bytes"
	"context"
	"encoding/json"
	"image"
	"image/jpeg"
	"math/rand/v2"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const desktopFixture = `
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

if (process.argv[2] !== 'org.example.stage4' || process.argv[3] !== 'Stage 4 fixture') process.exit(2);
const file = name => new URL(name, import.meta.url);
let grant;

for await (const line of createInterface({ input: process.stdin })) {
    const { tool, args } = JSON.parse(line);
    let response;
    if (tool === 'desktop_snapshot') {
        const pressed = existsSync(file('clicks'));
        grant = { snapshot: randomUUID(), control: randomUUID() };
        const image = existsSync(file('bad-frame')) ? 'AA==' :
            readFileSync(file(pressed ? 'after.jpg' : 'before.jpg')).toString('base64');
        response = { result: {
            snapshot_id: grant.snapshot, expires_at: Date.now() + 30000, width: 640, height: 480, image,
            controls: [{ id: grant.control, label: pressed ? 'On' : 'Off', role: 'AXButton',
                         x: 50, y: 50, width: 100, height: 40 }]
        } };
    } else if (tool === 'desktop_click' && grant?.snapshot === args.snapshot_id &&
               grant.control === args.control_id) {
        grant = undefined;
        appendFileSync(file('clicks'), 'clicked\n');
        response = { result: { status: 'ok' } };
    } else {
        response = { error: 'INVALID_SNAPSHOT' };
    }
    process.stdout.write(JSON.stringify(response) + '\n');
}
`

func TestDesktopToolsThroughGateway(t *testing.T) {
	g, node, cert := newCLITestGateway(t)
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	_, session := g.openMCP(t, ctx)
	dir := t.TempDir()
	beforeImage := writeDesktopJPEG(t, filepath.Join(dir, "before.jpg"), 1)
	afterImage := writeDesktopJPEG(t, filepath.Join(dir, "after.jpg"), 2)
	helper := filepath.Join(dir, "desktop-fixture.mjs")
	if err := os.WriteFile(helper, []byte("#!"+node+"\n"+desktopFixture), 0700); err != nil {
		t.Fatal(err)
	}
	markers, _ := g.startTestCLI(t, ctx, node, cert, func(code string) string { return code },
		"MAC_MCP_DESKTOP_HELPER="+helper,
		"MAC_MCP_DESKTOP_BUNDLE_ID=org.example.stage4",
		"MAC_MCP_DESKTOP_WINDOW_TITLE=Stage 4 fixture",
	)
	marker := nextCLIMarker(t, ctx, markers)
	waitForCLIPing(t, ctx, session, marker)

	tools, err := session.ListTools(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	readOnly := map[string]bool{}
	for _, tool := range tools.Tools {
		if tool.Annotations != nil {
			readOnly[tool.Name] = tool.Annotations.ReadOnlyHint
		}
	}
	if read, found := readOnly[desktopClickTool]; !found || read || !readOnly[desktopSnapshotTool] {
		t.Fatal("incorrect MCP annotations for desktop tools")
	}

	snapshot := func() toolOutcome {
		return callDeviceTool(ctx, session, desktopSnapshotTool, nil)
	}
	click := func(frame desktopSnapshotInfo) toolOutcome {
		return callDeviceTool(ctx, session, desktopClickTool, map[string]any{
			"snapshot_id": frame.SnapshotID,
			"control_id":  frame.Controls[0].ID,
		})
	}
	original := expectDesktopSnapshot(t, snapshot(), "Off", beforeImage)
	result := click(original)
	if result.err != nil || result.result == nil || result.result.IsError {
		t.Fatalf("desktop_click failed: %v", result.err)
	}
	requireToolError(t, click(original), "INVALID_SNAPSHOT")
	changed := expectDesktopSnapshot(t, snapshot(), "On", afterImage)
	if changed.SnapshotID == original.SnapshotID {
		t.Fatal("the helper reused a snapshot ID")
	}
	select {
	case conn := <-g.agentConnections:
		_ = conn.Close()
	case <-ctx.Done():
		t.Fatal("did not find the original agent connection")
	}
	if nextCLIMarker(t, ctx, markers) != marker {
		t.Fatal("the same CLI process did not reconnect")
	}
	waitForCLIPing(t, ctx, session, marker)
	requireToolError(t, click(changed), "INVALID_SNAPSHOT")
	expectDesktopSnapshot(t, snapshot(), "On", afterImage)

	if err := os.WriteFile(filepath.Join(dir, "bad-frame"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	requireToolError(t, snapshot(), "INVALID_DEVICE_RESULT")
	if count, err := os.ReadFile(filepath.Join(dir, "clicks")); err != nil || string(count) != "clicked\n" {
		t.Fatalf("expected one press, found %q (%v)", count, err)
	}
}

func expectDesktopSnapshot(t *testing.T, outcome toolOutcome, label string, jpeg []byte) desktopSnapshotInfo {
	t.Helper()
	if outcome.err != nil || outcome.result == nil || outcome.result.IsError || len(outcome.result.Content) != 2 {
		t.Fatalf("desktop_snapshot did not return an image and text: %v", outcome.err)
	}
	image, ok := outcome.result.Content[0].(*mcp.ImageContent)
	if !ok || image.MIMEType != "image/jpeg" || !bytes.Equal(image.Data, jpeg) {
		t.Fatal("the MCP image did not preserve the fixture JPEG")
	}
	text, ok := outcome.result.Content[1].(*mcp.TextContent)
	if !ok {
		t.Fatal("control metadata was missing from the MCP response")
	}
	var info desktopSnapshotInfo
	if err := json.Unmarshal([]byte(text.Text), &info); err != nil {
		t.Fatal(err)
	}
	if info.Width != 640 || info.Height != 480 || len(info.Controls) != 1 || info.Controls[0].Label != label {
		t.Fatalf("unexpected desktop control metadata: %+v", info)
	}
	return info
}

func writeDesktopJPEG(t *testing.T, path string, seed uint64) []byte {
	t.Helper()
	picture := image.NewRGBA(image.Rect(0, 0, 640, 480))
	random := rand.NewPCG(seed, 17)
	for i := 0; i < len(picture.Pix); i += 4 {
		rgb := random.Uint64()
		picture.Pix[i] = byte(rgb)
		picture.Pix[i+1] = byte(rgb >> 8)
		picture.Pix[i+2] = byte(rgb >> 16)
		picture.Pix[i+3] = 255
	}
	var out bytes.Buffer
	if err := jpeg.Encode(&out, picture, &jpeg.Options{Quality: 64}); err != nil {
		t.Fatal(err)
	}
	if out.Len() <= 64<<10 || out.Len() > maxDesktopImage {
		t.Fatalf("the fixture JPEG needs to exercise Stage 4's larger frames, got %d bytes", out.Len())
	}
	if err := os.WriteFile(path, out.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}
