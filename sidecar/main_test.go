package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/godwit-email/godwit/core"
)

type memoryKeyring struct {
	mu   sync.Mutex
	data map[string]string
}

func (m *memoryKeyring) Get(service, user string) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if v, ok := m.data[service+"\x00"+user]; ok {
		return v, nil
	}
	return "", core.ErrSecretNotFound
}

func (m *memoryKeyring) Set(service, user, secret string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.data == nil {
		m.data = map[string]string{}
	}
	m.data[service+"\x00"+user] = secret
	return nil
}

func (m *memoryKeyring) Delete(service, user string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.data, service+"\x00"+user)
	return nil
}

func TestParseProxyOption(t *testing.T) {
	if _, err := parseProxyOption("system", ""); err != nil {
		t.Fatalf("system: %v", err)
	}
	d, err := parseProxyOption("direct", "")
	if err != nil || d.systemProxyFunc()(&url.URL{Scheme: "https", Host: "example.com"}) != nil {
		t.Fatalf("direct failed: %v", err)
	}
	c, err := parseProxyOption("custom", "socks5://user:pass@127.0.0.1:1080")
	if err != nil {
		t.Fatalf("custom valid: %v", err)
	}
	got := c.systemProxyFunc()(&url.URL{Scheme: "https", Host: "example.com"})
	if got == nil || got.Host != "127.0.0.1:1080" || got.Scheme != "socks5" {
		t.Fatalf("unexpected custom proxy: %v", got)
	}
	hp, err := parseProxyOption("custom", "https://proxy.example.com")
	if err != nil || hp.url.Host != "proxy.example.com:443" {
		t.Fatalf("https default port failed: %+v %v", hp, err)
	}
	for _, tc := range [][2]string{
		{"custom", ""},
		{"custom", "ftp://127.0.0.1:21"},
		{"custom", "socks5://127.0.0.1"},
		{"custom", "http://:8080"},
		{"unknown", ""},
	} {
		if _, err := parseProxyOption(tc[0], tc[1]); err == nil {
			t.Fatalf("expected error for %v", tc)
		}
	}
}

func TestSanitizeFilename(t *testing.T) {
	cases := map[string]string{
		"../../etc/passwd": "passwd",
		`C:\dir\a:b*c.pdf`: "a_b_c.pdf",
		"...":              "attachment",
		"   ":              "attachment",
		"invoice 2026.pdf": "invoice 2026.pdf",
	}
	for in, want := range cases {
		if got := sanitizeFilename(in); got != want {
			t.Errorf("sanitizeFilename(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestAPIServerAuthRPCAndUpload(t *testing.T) {
	dataDir := t.TempDir()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	svc, err := core.New(ctx, core.Options{
		DataDir:     dataDir,
		Keyring:     &memoryKeyring{},
		SystemProxy: func(*url.URL) *url.URL { return nil },
	})
	if err != nil {
		t.Fatalf("core.New: %v", err)
	}
	defer func() { _ = svc.Close() }()

	uiCtx := core.WithUISession(ctx, svc)
	token := strings.Repeat("a", 40)
	shutCalled := make(chan struct{}, 1)
	api, err := newAPIServer(svc, uiCtx, token, "test", "0.1.0-test", dataDir, func() {
		select {
		case shutCalled <- struct{}{}:
		default:
		}
	})
	if err != nil {
		t.Fatalf("newAPIServer: %v", err)
	}
	ts := httptest.NewServer(api.handler())
	defer ts.Close()

	// Health requires no token.
	resp, err := http.Get(ts.URL + "/health")
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("health: err=%v status=%v", err, resp)
	}
	_ = resp.Body.Close()

	// RPC rejects missing/wrong token.
	for _, hdr := range []string{"", "Bearer wrong"} {
		req, _ := http.NewRequest(http.MethodPost, ts.URL+"/rpc", strings.NewReader(`{"method":"ListAccounts","params":[]}`))
		if hdr != "" {
			req.Header.Set("Authorization", hdr)
		}
		r, err := http.DefaultClient.Do(req)
		if err != nil || r.StatusCode != http.StatusUnauthorized {
			t.Fatalf("auth %q: err=%v status=%v", hdr, err, r)
		}
		_ = r.Body.Close()
	}

	// Valid RPC returns providers and empty accounts.
	callRPC := func(body string) map[string]any {
		t.Helper()
		req, _ := http.NewRequest(http.MethodPost, ts.URL+"/rpc", strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("Content-Type", "application/json")
		r, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("rpc %s: %v", body, err)
		}
		defer r.Body.Close()
		var out map[string]any
		if err := json.NewDecoder(r.Body).Decode(&out); err != nil {
			t.Fatalf("decode: %v", err)
		}
		return out
	}

	prov := callRPC(`{"method":"ListProviders","params":[]}`)
	if prov["ok"] != true {
		t.Fatalf("ListProviders failed: %v", prov)
	}
	bad := callRPC(`{"method":"DoesNotExist","params":[]}`)
	if bad["ok"] != false {
		t.Fatalf("expected error for unknown method: %v", bad)
	}

	// Upload stays confined under dataDir/cache/uploads.
	upReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/media/upload", bytes.NewReader([]byte("hello mail")))
	upReq.Header.Set("Authorization", "Bearer "+token)
	upReq.Header.Set("X-Filename", `..%5C%E6%8A%A5%E5%91%8A.txt`)
	upResp, err := http.DefaultClient.Do(upReq)
	if err != nil || upResp.StatusCode != http.StatusOK {
		t.Fatalf("upload: err=%v status=%v", err, upResp)
	}
	defer upResp.Body.Close()
	var upOut struct {
		OK       bool   `json:"ok"`
		Path     string `json:"path"`
		Filename string `json:"filename"`
		Size     int64  `json:"size"`
	}
	if err := json.NewDecoder(upResp.Body).Decode(&upOut); err != nil {
		t.Fatalf("decode upload: %v", err)
	}
	rel, err := filepath.Rel(filepath.Join(dataDir, "cache", "uploads"), upOut.Path)
	if !upOut.OK || err != nil || strings.HasPrefix(rel, "..") || upOut.Filename != "报告.txt" || upOut.Size != 10 {
		t.Fatalf("unexpected upload output: %+v (rel=%q err=%v)", upOut, rel, err)
	}
	if raw, err := os.ReadFile(upOut.Path); err != nil || string(raw) != "hello mail" {
		t.Fatalf("uploaded bytes mismatch: %q %v", raw, err)
	}
}

func TestReadStdinInit(t *testing.T) {
	valid := `{"token":"` + strings.Repeat("b", 48) + `","proxyMode":"custom","proxyUrl":"http://u:p@127.0.0.1:8080"}` + "\n"
	cfg, err := readStdinInit(bufio.NewReader(strings.NewReader(valid)))
	if err != nil || len(cfg.Token) != 48 || cfg.ProxyMode != "custom" {
		t.Fatalf("valid init failed: %+v %v", cfg, err)
	}
	for _, bad := range []string{"", "not-json\n", `{"token":"short"}` + "\n"} {
		if _, err := readStdinInit(bufio.NewReader(strings.NewReader(bad))); err == nil {
			t.Fatalf("expected error for %q", bad)
		}
	}
}

func TestIsDisallowedRemoteHost(t *testing.T) {
	for _, blocked := range []string{"localhost", "a.localhost", "127.0.0.1", "169.254.169.254", "10.0.0.1", "192.168.1.5", "::1", "0.0.0.0"} {
		if !isDisallowedRemoteHost(blocked) {
			t.Errorf("expected %q to be blocked", blocked)
		}
	}
	for _, allowed := range []string{"cdn.example.com", "93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"} {
		if isDisallowedRemoteHost(allowed) {
			t.Errorf("expected %q to be allowed", allowed)
		}
	}
}
