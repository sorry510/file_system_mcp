package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"slices"
	"time"
)

const (
	chatGPTOrigin   = "https://chatgpt.com"
	chatGPTClientID = chatGPTOrigin + "/oauth/client.json"
	chatGPTRedirect = chatGPTOrigin + "/connector_platform_oauth_redirect"
)

type oauthClient struct {
	id          string
	redirectURI string
}

func loadChatGPTClient() (oauthClient, error) {
	client := &http.Client{
		Timeout: 8 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	// Fetch only the configured client document. Request parameters never select the URL.
	resp, err := client.Get(chatGPTClientID)
	if err != nil {
		return oauthClient{}, fmt.Errorf("fetch ChatGPT client metadata: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return oauthClient{}, fmt.Errorf("fetch ChatGPT client metadata: HTTP %d", resp.StatusCode)
	}
	const maxSize = 64 << 10
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxSize+1))
	if err != nil || len(data) > maxSize {
		return oauthClient{}, fmt.Errorf("could not read ChatGPT client metadata")
	}
	var metadata struct {
		ClientID         string   `json:"client_id"`
		RedirectURIs     []string `json:"redirect_uris"`
		GrantTypes       []string `json:"grant_types"`
		ResponseTypes    []string `json:"response_types"`
		TokenAuthMethod  string   `json:"token_endpoint_auth_method"`
		TokenAuthMethods []string `json:"token_endpoint_auth_methods_supported"`
	}
	if err := json.Unmarshal(data, &metadata); err != nil {
		return oauthClient{}, fmt.Errorf("decode ChatGPT client metadata: %w", err)
	}
	methods := metadata.TokenAuthMethods
	if len(methods) == 0 {
		methods = []string{metadata.TokenAuthMethod}
	}
	if metadata.ClientID != chatGPTClientID || !slices.Contains(metadata.RedirectURIs, chatGPTRedirect) ||
		!slices.Contains(metadata.GrantTypes, "authorization_code") ||
		!slices.Contains(metadata.ResponseTypes, "code") || !slices.Contains(methods, "none") {
		return oauthClient{}, fmt.Errorf("ChatGPT client metadata does not support the configured OAuth flow")
	}
	return oauthClient{id: chatGPTClientID, redirectURI: chatGPTRedirect}, nil
}
