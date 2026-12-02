package main

import (
	"context"
	"net/http"
	"net/url"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/auth"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/modelcontextprotocol/go-sdk/oauthex"
)

const (
	mcpPath              = "/mcp"
	mcpScope             = "mcp:use"
	resourceMetadataPath = "/.well-known/oauth-protected-resource"
)

func newGateway(issuer *url.URL, ownerKey []byte, client oauthClient, deviceKey string) (http.Handler, error) {
	agent, err := newAgentRelay(deviceKey, ownerKey)
	if err != nil {
		return nil, err
	}
	origin := issuer.String()
	oauth, err := newAuthorizationServer(origin, ownerKey, client)
	if err != nil {
		return nil, err
	}

	resourceMetadata := auth.ProtectedResourceMetadataHandler(&oauthex.ProtectedResourceMetadata{
		Resource:               origin + mcpPath,
		AuthorizationServers:   []string{origin},
		ScopesSupported:        []string{mcpScope},
		BearerMethodsSupported: []string{"header"},
		ResourceName:           "Personal Mac MCP",
	})
	mux := http.NewServeMux()
	mux.Handle(resourceMetadataPath, resourceMetadata)
	mux.Handle(resourceMetadataPath+mcpPath, resourceMetadata)
	mux.HandleFunc("GET /.well-known/oauth-authorization-server", oauth.serveMetadata)
	mux.HandleFunc("GET "+authorizePath, oauth.authorize)
	mux.HandleFunc("POST "+authorizePath, oauth.authorize)
	mux.HandleFunc("POST "+tokenPath, oauth.token)

	server := mcp.NewServer(&mcp.Implementation{Name: "personal-mac-mcp", Version: "0.1.0"}, nil)
	mcp.AddTool(server, &mcp.Tool{
		Name:        "server_ping",
		Description: "Check if the MCP gateway is online.",
		Annotations: &mcp.ToolAnnotations{ReadOnlyHint: true},
		Meta: mcp.Meta{
			"securitySchemes": []map[string]any{{"type": "oauth2", "scopes": []string{mcpScope}}},
		},
	}, func(context.Context, *mcp.CallToolRequest, struct{}) (*mcp.CallToolResult, any, error) {
		return &mcp.CallToolResult{
			Content: []mcp.Content{&mcp.TextContent{Text: "personal-mac-mcp: server_pong"}},
		}, nil, nil
	})
	if agent != nil {
		mux.HandleFunc("GET "+agentPath, agent.accept)
		mcp.AddTool(server, &mcp.Tool{
			Name:        macPingTool,
			Description: "Check whether the connected Mac is online and return its CLI probe marker.",
			Annotations: &mcp.ToolAnnotations{ReadOnlyHint: true},
			InputSchema: map[string]any{"type": "object", "additionalProperties": false},
			Meta: mcp.Meta{
				"securitySchemes": []map[string]any{{"type": "oauth2", "scopes": []string{mcpScope}}},
			},
		}, func(ctx context.Context, _ *mcp.CallToolRequest, _ struct{}) (*mcp.CallToolResult, macPingResult, error) {
			result, err := agent.ping(ctx)
			return nil, result, err
		})
	}
	transport := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return server }, &mcp.StreamableHTTPOptions{
		Stateless:    true,
		JSONResponse: true,
		// The gateway checks the configured Host before applying the transport.
		DisableLocalhostProtection: true,
	})
	protected := auth.RequireBearerToken(oauth.verifyToken, &auth.RequireBearerTokenOptions{
		ResourceMetadataURL: origin + resourceMetadataPath + mcpPath,
		Scopes:              []string{mcpScope},
	})(http.MaxBytesHandler(transport, 64<<10))
	mux.Handle(mcpPath, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if values := r.Header.Values("Origin"); len(values) > 0 &&
			(len(values) != 1 || (values[0] != origin && values[0] != chatGPTOrigin)) {
			http.Error(w, "origin not allowed", http.StatusForbidden)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		protected.ServeHTTP(w, r)
	}))

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.EqualFold(r.Host, issuer.Host) {
			http.Error(w, "host does not match MCP_PUBLIC_ORIGIN", http.StatusForbidden)
			return
		}
		mux.ServeHTTP(w, r)
	}), nil
}
