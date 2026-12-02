package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/modelcontextprotocol/go-sdk/oauthex"
)

const testVerifier = "0123456789abcdefghijklmnopqrstuvwxyz-._~012"

type gatewayFixture struct {
	origin           string
	client           *http.Client
	key              string
	server           *httptest.Server
	agentConnections <-chan net.Conn
}

func newTestGateway(t *testing.T, deviceKey string) gatewayFixture {
	t.Helper()
	local := httptest.NewUnstartedServer(nil)
	t.Cleanup(local.Close)
	scheme := "http://"
	if deviceKey != "" {
		scheme = "https://"
	}
	origin := scheme + local.Listener.Addr().String()
	issuer, err := parseOrigin(origin)
	if err != nil {
		t.Fatal(err)
	}
	key := bytes.Repeat([]byte{0xa1}, 32)
	handler, err := newGateway(issuer, key, oauthClient{id: chatGPTClientID, redirectURI: chatGPTRedirect}, deviceKey)
	if err != nil {
		t.Fatal(err)
	}
	local.Config.Handler = handler
	var agentConnections chan net.Conn
	if deviceKey == "" {
		local.Start()
	} else {
		agentConnections = make(chan net.Conn, 4)
		local.Config.ConnState = func(conn net.Conn, state http.ConnState) {
			if state == http.StateHijacked {
				select {
				case agentConnections <- conn:
				default:
				}
			}
		}
		local.StartTLS()
	}
	client := local.Client()
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return gatewayFixture{
		origin: origin, client: client, key: hex.EncodeToString(key), server: local,
		agentConnections: agentConnections,
	}
}

func (g gatewayFixture) authorizeParams() url.Values {
	digest := sha256.Sum256([]byte(testVerifier))
	return url.Values{
		"client_id":             {chatGPTClientID},
		"redirect_uri":          {chatGPTRedirect},
		"response_type":         {"code"},
		"scope":                 {mcpScope},
		"resource":              {g.origin + mcpPath},
		"state":                 {"test-state"},
		"code_challenge":        {base64.RawURLEncoding.EncodeToString(digest[:])},
		"code_challenge_method": {"S256"},
	}
}

func (g gatewayFixture) tokenParams(code string) url.Values {
	return url.Values{
		"grant_type":    {"authorization_code"},
		"client_id":     {chatGPTClientID},
		"redirect_uri":  {chatGPTRedirect},
		"resource":      {g.origin + mcpPath},
		"code":          {code},
		"code_verifier": {testVerifier},
	}
}

func (g gatewayFixture) issueCode(t *testing.T) string {
	t.Helper()
	params := g.authorizeParams()
	params.Set("owner_key", g.key)
	req, err := http.NewRequest(http.MethodPost, g.origin+authorizePath, strings.NewReader(params.Encode()))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Origin", g.origin)
	resp, err := g.client.Do(req)
	callback := responseLocation(t, checkResponse(t, resp, err, http.StatusSeeOther))
	if callback.Query().Get("state") != params.Get("state") || callback.Query().Get("iss") != g.origin ||
		callback.Scheme+"://"+callback.Host+callback.Path != chatGPTRedirect {
		t.Fatal("callback origin, path, state, or issuer did not match")
	}
	code := callback.Query().Get("code")
	if code == "" {
		t.Fatal("the callback did not contain an authorization code")
	}
	return code
}

func checkResponse(t *testing.T, resp *http.Response, err error, status int) *http.Response {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = resp.Body.Close() })
	if resp.StatusCode != status {
		t.Fatalf("%s %s returned %d, want %d", resp.Request.Method, resp.Request.URL.Path, resp.StatusCode, status)
	}
	return resp
}

func responseLocation(t *testing.T, resp *http.Response) *url.URL {
	t.Helper()
	location, err := resp.Location()
	if err != nil {
		t.Fatal(err)
	}
	return location
}

func decodeJSON(t *testing.T, resp *http.Response, out any) {
	t.Helper()
	if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
		t.Fatal(err)
	}
}

func assertOAuthError(t *testing.T, resp *http.Response, code string) {
	t.Helper()
	var body struct {
		Error string
	}
	decodeJSON(t, resp, &body)
	if body.Error != code {
		t.Errorf("got OAuth error %q, want %q", body.Error, code)
	}
}

func TestGatewayOAuthAndMCP(t *testing.T) {
	g := newTestGateway(t, "")
	resp, err := g.client.Post(g.origin+mcpPath, "application/json", strings.NewReader("{}"))
	checkResponse(t, resp, err, http.StatusUnauthorized)
	metadataURL := g.origin + resourceMetadataPath + mcpPath
	if !strings.Contains(resp.Header.Get("WWW-Authenticate"), `resource_metadata="`+metadataURL+`"`) {
		t.Fatal("the bearer challenge does not point to the resource metadata")
	}
	req, err := http.NewRequest(http.MethodPost, g.origin+mcpPath, strings.NewReader("{}"))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer unknown-token")
	resp, err = g.client.Do(req)
	checkResponse(t, resp, err, http.StatusUnauthorized)
	if !strings.Contains(resp.Header.Get("WWW-Authenticate"), `error="invalid_token"`) {
		t.Fatal("the bearer challenge did not identify an invalid token")
	}
	metadata, err := oauthex.GetProtectedResourceMetadata(t.Context(), metadataURL, g.origin+mcpPath, g.client)
	if err != nil {
		t.Fatal(err)
	}
	if len(metadata.AuthorizationServers) != 1 || metadata.AuthorizationServers[0] != g.origin {
		t.Fatalf("unexpected authorization servers: %v", metadata.AuthorizationServers)
	}
	authMetadata, err := oauthex.GetAuthServerMeta(t.Context(), g.origin+"/.well-known/oauth-authorization-server", g.origin, g.client)
	if err != nil {
		t.Fatal(err)
	}
	if authMetadata == nil || !authMetadata.ClientIDMetadataDocumentSupported ||
		!authMetadata.AuthorizationResponseIssParameterSupported ||
		authMetadata.AuthorizationEndpoint != g.origin+authorizePath || authMetadata.TokenEndpoint != g.origin+tokenPath {
		t.Fatalf("unexpected authorization server metadata: %+v", authMetadata)
	}

	params := g.authorizeParams()
	resp, err = g.client.Get(authMetadata.AuthorizationEndpoint + "?" + params.Encode())
	checkResponse(t, resp, err, http.StatusOK)
	if resp.Header.Get("Referrer-Policy") != "strict-origin" {
		t.Fatal("the approval page must keep the browser Origin without sharing the query")
	}
	form, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(form, []byte(`name="owner_key"`)) ||
		!bytes.Contains(form, []byte(`name="code_challenge" value="`+params.Get("code_challenge")+`"`)) {
		t.Fatal("the approval form is missing the owner key or challenge input")
	}

	params = g.tokenParams(g.issueCode(t))
	resp, err = g.client.PostForm(authMetadata.TokenEndpoint, params)
	checkResponse(t, resp, err, http.StatusOK)
	var tokens struct {
		Access    string `json:"access_token"`
		Type      string `json:"token_type"`
		Scope     string `json:"scope"`
		ExpiresIn int    `json:"expires_in"`
		Refresh   string `json:"refresh_token"`
	}
	decodeJSON(t, resp, &tokens)
	if tokens.Access == "" || tokens.Type != "Bearer" || tokens.Scope != mcpScope || tokens.ExpiresIn != 3600 || tokens.Refresh != "" {
		t.Fatal("unexpected OAuth token response")
	}
	resp, err = g.client.PostForm(authMetadata.TokenEndpoint, params)
	assertOAuthError(t, checkResponse(t, resp, err, http.StatusBadRequest), "invalid_grant")

	client := mcp.NewClient(&mcp.Implementation{Name: "gateway-test", Version: "0.1.0"}, nil)
	session, err := client.Connect(t.Context(), &mcp.StreamableClientTransport{
		Endpoint:             g.origin + mcpPath,
		DisableStandaloneSSE: true,
		HTTPClient:           &http.Client{Transport: bearerTransport{token: tokens.Access, base: http.DefaultTransport}},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = session.Close() })
	tools, err := session.ListTools(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(tools.Tools) != 1 || tools.Tools[0].Name != "server_ping" || !tools.Tools[0].Annotations.ReadOnlyHint {
		t.Fatalf("unexpected tools: %+v", tools.Tools)
	}
	result, err := session.CallTool(t.Context(), &mcp.CallToolParams{Name: "server_ping"})
	if err != nil {
		t.Fatal(err)
	}
	if result.IsError || len(result.Content) != 1 {
		t.Fatalf("unexpected tool result: %+v", result)
	}
	content, ok := result.Content[0].(*mcp.TextContent)
	if !ok || content.Text != "personal-mac-mcp: server_pong" {
		t.Fatalf("unexpected tool content: %+v", result.Content[0])
	}
}

type bearerTransport struct {
	token string
	base  http.RoundTripper
}

func (b bearerTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	req = req.Clone(req.Context())
	req.Header.Set("Authorization", "Bearer "+b.token)
	return b.base.RoundTrip(req)
}

func TestAuthorizationRestrictions(t *testing.T) {
	g := newTestGateway(t, "")
	params := g.authorizeParams()
	params.Set("owner_key", strings.Repeat("b2", 32))
	resp, err := g.client.PostForm(g.origin+authorizePath, params)
	checkResponse(t, resp, err, http.StatusForbidden)

	params.Set("owner_key", g.key)
	params.Set("redirect_uri", chatGPTRedirect+"?next=https://example.test")
	resp, err = g.client.PostForm(g.origin+authorizePath, params)
	checkResponse(t, resp, err, http.StatusBadRequest)
	if resp.Header.Get("Location") != "" {
		t.Fatal("the authorization server redirected to an unregistered URI")
	}

	for _, tc := range []struct {
		name, param, value, errorCode string
	}{
		{"wrong resource", "resource", "https://example.test/mcp", "invalid_target"},
		{"plain PKCE", "code_challenge_method", "plain", "invalid_request"},
		{"denied consent", "decision", "deny", "access_denied"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			params := g.authorizeParams()
			params.Set(tc.param, tc.value)
			resp, err := g.client.PostForm(g.origin+authorizePath, params)
			callback := responseLocation(t, checkResponse(t, resp, err, http.StatusSeeOther))
			if callback.Query().Get("error") != tc.errorCode || callback.Query().Get("iss") != g.origin ||
				callback.Query().Get("state") != params.Get("state") || callback.Query().Has("code") {
				t.Fatalf("unexpected error callback: %s", callback.Redacted())
			}
		})
	}

	params = g.tokenParams(g.issueCode(t))
	params.Set("resource", "https://example.test/mcp")
	resp, err = g.client.PostForm(g.origin+tokenPath, params)
	assertOAuthError(t, checkResponse(t, resp, err, http.StatusBadRequest), "invalid_target")
	params.Set("resource", g.origin+mcpPath)
	params.Set("code_verifier", strings.Repeat("a", 43))
	resp, err = g.client.PostForm(g.origin+tokenPath, params)
	assertOAuthError(t, checkResponse(t, resp, err, http.StatusBadRequest), "invalid_grant")
}

func TestGatewayRejectsUnexpectedOriginAndHost(t *testing.T) {
	g := newTestGateway(t, "")
	req, err := http.NewRequest(http.MethodPost, g.origin+mcpPath, strings.NewReader("{}"))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Origin", "https://example.test")
	resp, err := g.client.Do(req)
	checkResponse(t, resp, err, http.StatusForbidden)

	req, err = http.NewRequest(http.MethodGet, g.origin+resourceMetadataPath+mcpPath, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Host = "example.test"
	resp, err = g.client.Do(req)
	checkResponse(t, resp, err, http.StatusForbidden)
}

func TestAuthorizationCodeCanBeRedeemedOnlyOnceConcurrently(t *testing.T) {
	g := newTestGateway(t, "")
	form := g.tokenParams(g.issueCode(t))
	start := make(chan struct{})
	results := make(chan int, 2)
	for range 2 {
		go func() {
			<-start
			resp, err := g.client.PostForm(g.origin+tokenPath, form)
			if err != nil {
				results <- 0
				return
			}
			_ = resp.Body.Close()
			results <- resp.StatusCode
		}()
	}
	close(start)
	first, second := <-results, <-results
	if !(first == http.StatusOK && second == http.StatusBadRequest ||
		second == http.StatusOK && first == http.StatusBadRequest) {
		t.Errorf("two requests with one code returned %d and %d", first, second)
	}
}
