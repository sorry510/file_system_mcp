package main

import (
	"encoding/hex"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}

func run() error {
	port := os.Getenv("MCP_PORT")
	if port == "" {
		port = "8080"
	}
	number, err := strconv.Atoi(port)
	if err != nil || number < 1 || number > 65535 {
		return fmt.Errorf("MCP_PORT must be a TCP port from 1 to 65535")
	}
	addr := net.JoinHostPort("127.0.0.1", strconv.Itoa(number))

	origin := os.Getenv("MCP_PUBLIC_ORIGIN")
	if origin == "" {
		origin = "http://" + addr
	}
	issuer, err := parseOrigin(origin)
	if err != nil {
		return err
	}
	ownerKey, err := hex.DecodeString(os.Getenv("MCP_OWNER_KEY"))
	if err != nil || len(ownerKey) != 32 {
		return fmt.Errorf("MCP_OWNER_KEY must contain 32 random bytes encoded as hex")
	}

	client, err := loadChatGPTClient()
	if err != nil {
		return err
	}
	handler, err := newGateway(issuer, ownerKey, client, os.Getenv("MAC_MCP_DEVICE_KEY"))
	if err != nil {
		return err
	}
	server := &http.Server{
		Addr:              addr,
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      approvalWait + processCallWait + 5*time.Second,
		IdleTimeout:       time.Minute,
		MaxHeaderBytes:    16 << 10,
	}
	log.Printf("listening on %s for %s", addr, issuer.Host)
	return server.ListenAndServe()
}

func parseOrigin(origin string) (*url.URL, error) {
	u, err := url.Parse(origin)
	if err != nil || u.Hostname() == "" || u.User != nil || u.ForceQuery ||
		u.RawQuery != "" || strings.Contains(origin, "#") ||
		(u.EscapedPath() != "" && u.EscapedPath() != "/") {
		return nil, fmt.Errorf("MCP_PUBLIC_ORIGIN must be an origin without a path, query, or fragment")
	}
	ip := net.ParseIP(u.Hostname())
	loopback := strings.EqualFold(u.Hostname(), "localhost") || ip.IsLoopback()
	if u.Scheme != "https" && !(u.Scheme == "http" && loopback) {
		return nil, fmt.Errorf("MCP_PUBLIC_ORIGIN must use HTTPS, or HTTP on loopback")
	}
	u.Host = strings.ToLower(u.Host)
	port := u.Port()
	if (u.Scheme == "https" && port == "443") || (u.Scheme == "http" && port == "80") {
		u.Host = strings.TrimSuffix(u.Host, ":"+port)
	}
	u.Path = ""
	return u, nil
}
