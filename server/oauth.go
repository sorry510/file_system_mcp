package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"html/template"
	"mime"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/go-oauth2/oauth2/v4"
	oautherrors "github.com/go-oauth2/oauth2/v4/errors"
	"github.com/go-oauth2/oauth2/v4/manage"
	"github.com/go-oauth2/oauth2/v4/models"
	oauthserver "github.com/go-oauth2/oauth2/v4/server"
	"github.com/go-oauth2/oauth2/v4/store"
	"github.com/modelcontextprotocol/go-sdk/auth"
)

const (
	authorizePath = "/oauth/authorize"
	tokenPath     = "/oauth/token"
	ownerID       = "owner"
)

type authorizationServer struct {
	issuer   string
	resource string
	ownerKey []byte
	client   oauthClient
	server   *oauthserver.Server
	codeLock sync.Mutex
}

func newAuthorizationServer(issuer string, ownerKey []byte, client oauthClient) (*authorizationServer, error) {
	tokens, err := store.NewMemoryTokenStore()
	if err != nil {
		return nil, err
	}
	clients := store.NewClientStore()
	if err := clients.Set(client.id, &models.Client{ID: client.id, Domain: client.redirectURI}); err != nil {
		return nil, err
	}

	resource := issuer + mcpPath
	manager := manage.NewManager()
	manager.MapClientStorage(clients)
	manager.MapTokenStorage(tokens)
	manager.MapAuthorizeGenerate(randomCode{})
	manager.MapAccessGenerate(randomAccessToken{})
	manager.SetAuthorizeCodeExp(3 * time.Minute)
	manager.SetAuthorizeCodeTokenCfg(&manage.Config{AccessTokenExp: time.Hour})
	manager.SetValidateURIHandler(func(registered, requested string) error {
		if registered != requested {
			return oautherrors.ErrInvalidRedirectURI
		}
		return nil
	})
	manager.SetExtractExtensionHandler(func(request *oauth2.TokenGenerateRequest, token oauth2.ExtendableTokenInfo) {
		// The authorization request has already been checked against the resource.
		// The manager copies this extension from the code to the access token.
		if request.Code == "" {
			token.SetExtension(url.Values{"resource": {resource}})
		}
	})

	server := oauthserver.NewServer(&oauthserver.Config{
		TokenType:                   "Bearer",
		AllowedResponseTypes:        []oauth2.ResponseType{oauth2.Code},
		AllowedGrantTypes:           []oauth2.GrantType{oauth2.AuthorizationCode},
		AllowedCodeChallengeMethods: []oauth2.CodeChallengeMethod{oauth2.CodeChallengeS256},
		ForcePKCE:                   true,
	}, manager)
	return &authorizationServer{issuer: issuer, resource: resource, ownerKey: ownerKey, client: client, server: server}, nil
}

type randomCode struct{}

func (randomCode) Token(context.Context, *oauth2.GenerateBasic) (string, error) {
	return rand.Text(), nil
}

type randomAccessToken struct{}

func (randomAccessToken) Token(context.Context, *oauth2.GenerateBasic, bool) (string, string, error) {
	return rand.Text(), "", nil
}

func (a *authorizationServer) serveMetadata(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"issuer":                 a.issuer,
		"authorization_endpoint": a.issuer + authorizePath,
		"token_endpoint":         a.issuer + tokenPath,
		"authorization_response_iss_parameter_supported": true,
		"client_id_metadata_document_supported":          true,
		"token_endpoint_auth_methods_supported":          []string{"none"},
		"response_types_supported":                       []string{"code"},
		"response_modes_supported":                       []string{"query"},
		"grant_types_supported":                          []string{"authorization_code"},
		"code_challenge_methods_supported":               []string{"S256"},
		"scopes_supported":                               []string{mcpScope},
	})
}

var approvalPage = template.Must(template.New("approval").Parse(`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Authorize Personal Mac MCP</title></head>
<body>
<h1>Allow ChatGPT to use Personal Mac MCP?</h1>
<p>Enter the owner key configured on this MCP server to give ChatGPT access.</p>
{{if .InvalidKey}}<p>The owner key did not match. Try again.</p>{{end}}
<form action="/oauth/authorize" method="post">
{{range $name, $value := .Values}}<input type="hidden" name="{{$name}}" value="{{$value}}">{{end}}
<label>Owner key <input type="password" name="owner_key" autocomplete="off"></label>
<button type="submit" name="decision" value="allow">Allow</button>
<button type="submit" name="decision" value="deny">Deny</button>
</form>
</body>
</html>`))

func (a *authorizationServer) authorize(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	// Keep the query out of Referer while retaining the form's Origin header.
	w.Header().Set("Referrer-Policy", "strict-origin")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; form-action 'self' "+chatGPTOrigin)

	if r.Method == http.MethodPost {
		origins := r.Header.Values("Origin")
		if r.Header.Get("Sec-Fetch-Site") == "cross-site" ||
			(len(origins) != 0 && (len(origins) != 1 || origins[0] != a.issuer)) {
			http.Error(w, "origin not allowed", http.StatusForbidden)
			return
		}
	}
	params, ok := oauthParameters(w, r)
	if !ok || params.Get("client_id") != a.client.id || params.Get("redirect_uri") != a.client.redirectURI {
		writeOAuthError(w, "invalid_request")
		return
	}

	req := &oauthserver.AuthorizeRequest{
		ResponseType:        oauth2.Code,
		ClientID:            a.client.id,
		RedirectURI:         a.client.redirectURI,
		State:               params.Get("state"),
		Scope:               mcpScope,
		UserID:              ownerID,
		CodeChallenge:       params.Get("code_challenge"),
		CodeChallengeMethod: oauth2.CodeChallengeS256,
		Request:             r,
	}
	switch {
	case params.Get("response_type") != "code":
		a.redirectAuthorization(w, r, req, map[string]any{"error": "unsupported_response_type"})
		return
	case !matchesResource(params, a.resource):
		a.redirectAuthorization(w, r, req, map[string]any{"error": "invalid_target"})
		return
	case params.Get("scope") != "" && params.Get("scope") != mcpScope:
		a.redirectAuthorization(w, r, req, map[string]any{"error": "invalid_scope"})
		return
	case params.Get("code_challenge_method") != "S256" || !validChallenge(req.CodeChallenge):
		a.redirectAuthorization(w, r, req, map[string]any{"error": "invalid_request"})
		return
	}
	if r.Method != http.MethodPost {
		renderApproval(w, params, http.StatusOK)
		return
	}
	if params.Get("decision") == "deny" {
		a.redirectAuthorization(w, r, req, map[string]any{"error": "access_denied"})
		return
	}
	key, err := hex.DecodeString(params.Get("owner_key"))
	if err != nil || subtle.ConstantTimeCompare(a.ownerKey, key) != 1 {
		renderApproval(w, params, http.StatusForbidden)
		return
	}
	code, err := a.server.GetAuthorizeToken(r.Context(), req)
	if err != nil {
		a.redirectAuthorization(w, r, req, map[string]any{"error": "server_error"})
		return
	}
	a.redirectAuthorization(w, r, req, a.server.GetAuthorizeData(oauth2.Code, code))
}

func renderApproval(w http.ResponseWriter, params url.Values, status int) {
	values := make(map[string]string)
	for _, name := range []string{
		"client_id", "redirect_uri", "response_type", "scope", "resource", "state", "code_challenge", "code_challenge_method",
	} {
		values[name] = params.Get(name)
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	_ = approvalPage.Execute(w, struct {
		Values     map[string]string
		InvalidKey bool
	}{values, status == http.StatusForbidden})
}

func (a *authorizationServer) redirectAuthorization(w http.ResponseWriter, r *http.Request, req *oauthserver.AuthorizeRequest, data map[string]any) {
	data["iss"] = a.issuer
	redirect, err := a.server.GetRedirectURI(req, data)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "server_error"})
		return
	}
	http.Redirect(w, r, redirect, http.StatusSeeOther)
}

var verifierPattern = regexp.MustCompile(`^[A-Za-z0-9._~-]{43,128}$`)

func (a *authorizationServer) token(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Pragma", "no-cache")
	params, ok := oauthParameters(w, r)
	switch {
	case !ok, params.Get("grant_type") == "":
		writeOAuthError(w, "invalid_request")
		return
	case params.Get("grant_type") != "authorization_code":
		writeOAuthError(w, "unsupported_grant_type")
		return
	case params.Get("client_id") != a.client.id, r.Header.Get("Authorization") != "",
		params.Has("client_secret"), params.Has("client_assertion"), params.Has("client_assertion_type"):
		writeOAuthError(w, "invalid_client")
		return
	case !matchesResource(params, a.resource):
		writeOAuthError(w, "invalid_target")
		return
	case params.Get("code") == "", params.Get("redirect_uri") != a.client.redirectURI,
		!verifierPattern.MatchString(params.Get("code_verifier")):
		writeOAuthError(w, "invalid_request")
		return
	}

	req := &oauth2.TokenGenerateRequest{
		ClientID:     a.client.id,
		Code:         params.Get("code"),
		RedirectURI:  a.client.redirectURI,
		CodeVerifier: params.Get("code_verifier"),
		Request:      r,
	}
	token, err := a.redeemCode(r.Context(), req)
	if err == oautherrors.ErrInvalidGrant {
		writeOAuthError(w, "invalid_grant")
		return
	}
	if err != nil {
		data, status, _ := a.server.GetErrorData(r.Context(), err)
		writeJSON(w, status, data)
		return
	}
	writeJSON(w, http.StatusOK, a.server.GetTokenData(token))
}

func (a *authorizationServer) redeemCode(ctx context.Context, req *oauth2.TokenGenerateRequest) (oauth2.TokenInfo, error) {
	// The OAuth library reads and removes a code in separate store operations.
	a.codeLock.Lock()
	defer a.codeLock.Unlock()
	return a.server.GetAccessToken(ctx, oauth2.AuthorizationCode, req)
}

func (a *authorizationServer) verifyToken(ctx context.Context, token string, _ *http.Request) (*auth.TokenInfo, error) {
	info, err := a.server.Manager.LoadAccessToken(ctx, token)
	if err != nil || info.GetUserID() != ownerID || info.GetClientID() != a.client.id {
		return nil, auth.ErrInvalidToken
	}
	extended, ok := info.(oauth2.ExtendableTokenInfo)
	if !ok || !matchesResource(extended.GetExtension(), a.resource) {
		return nil, auth.ErrInvalidToken
	}
	return &auth.TokenInfo{
		UserID:     info.GetUserID(),
		Scopes:     strings.Fields(info.GetScope()),
		Expiration: info.GetAccessCreateAt().Add(info.GetAccessExpiresIn()),
	}, nil
}

func oauthParameters(w http.ResponseWriter, r *http.Request) (url.Values, bool) {
	const maxSize = 8 << 10
	var params url.Values
	if r.Method == http.MethodPost {
		mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if err != nil || mediaType != "application/x-www-form-urlencoded" || r.URL.RawQuery != "" {
			return nil, false
		}
		r.Body = http.MaxBytesReader(w, r.Body, maxSize)
		if err := r.ParseForm(); err != nil {
			return nil, false
		}
		params = r.PostForm
	} else {
		if len(r.URL.RawQuery) > maxSize {
			return nil, false
		}
		var err error
		params, err = url.ParseQuery(r.URL.RawQuery)
		if err != nil {
			return nil, false
		}
	}
	for name, values := range params {
		if name != "resource" && len(values) > 1 {
			return nil, false
		}
	}
	return params, true
}

func matchesResource(params url.Values, resource string) bool {
	return len(params["resource"]) == 1 && params.Get("resource") == resource
}

func validChallenge(challenge string) bool {
	decoded, err := base64.RawURLEncoding.Strict().DecodeString(challenge)
	return err == nil && len(challenge) == 43 && len(decoded) == 32
}

func writeOAuthError(w http.ResponseWriter, code string) {
	writeJSON(w, http.StatusBadRequest, map[string]string{"error": code})
}

func writeJSON(w http.ResponseWriter, status int, data any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(data)
}
