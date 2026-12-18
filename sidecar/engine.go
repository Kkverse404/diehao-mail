// [INPUT]: EngineConfig (profileID, dataDir, lang, version, proxy, keyring) and parent context.
// [OUTPUT]: Reusable Engine wrapping core.Service, UI session context, and leak-free proxy HTTP clients.
// [POS]: Process-agnostic core wrapper inside sidecar/, kept free of os.Exit/signals for future mobile reuse.
// [PROTOCOL]: Update this header and sidecar/CLAUDE.md when EngineConfig or core.Options bindings change.
package main

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/godwit-email/godwit/core"
	"github.com/godwit-email/godwit/core/events"
	"github.com/godwit-email/godwit/ownerlock"
)

// Compile-time check pinning the core.Service surface used directly by sidecar.
type requiredCoreService interface {
	Close() error
	Redact(string) string
	SetUIForeground(context.Context, bool) error
	Subscribe() (<-chan events.Event, func())
	CachedImage(context.Context, string) (core.CachedImageFile, error)
	SenderAvatar(context.Context, int64, bool) (core.Avatar, error)
	ContactAvatar(context.Context, string) (core.Avatar, error)
	GetAttachment(context.Context, int64) (string, core.AttachmentInfo, error)
}

var _ requiredCoreService = (*core.Service)(nil)

type proxySpec struct {
	mode string
	url  *url.URL
}

func parseProxyOption(mode, rawURL string) (proxySpec, error) {
	m := strings.ToLower(strings.TrimSpace(mode))
	if m == "" {
		m = "system"
	}
	switch m {
	case "system", "direct":
		return proxySpec{mode: m}, nil
	case "custom":
		trimmed := strings.TrimSpace(rawURL)
		if trimmed == "" {
			return proxySpec{}, errors.New("proxyUrl is required when proxyMode=custom")
		}
		u, err := url.Parse(trimmed)
		if err != nil {
			return proxySpec{}, fmt.Errorf("invalid proxyUrl: %w", err)
		}
		scheme := strings.ToLower(u.Scheme)
		if scheme != "http" && scheme != "https" && scheme != "socks5" && scheme != "socks5h" {
			return proxySpec{}, fmt.Errorf("unsupported proxy scheme %q (want http, https, socks5, or socks5h)", u.Scheme)
		}
		if u.Hostname() == "" {
			return proxySpec{}, errors.New("proxyUrl host is empty")
		}
		portStr := u.Port()
		if portStr == "" {
			switch scheme {
			case "http":
				portStr = "80"
			case "https":
				portStr = "443"
			default:
				return proxySpec{}, errors.New("proxyUrl must include a valid port (1-65535)")
			}
			host := u.Hostname()
			if strings.Contains(host, ":") {
				host = "[" + host + "]"
			}
			u.Host = host + ":" + portStr
		}
		port, err := strconv.Atoi(portStr)
		if err != nil || port < 1 || port > 65535 {
			return proxySpec{}, errors.New("proxyUrl must include a valid port (1-65535)")
		}
		u.Scheme = scheme
		return proxySpec{mode: "custom", url: u}, nil
	default:
		return proxySpec{}, fmt.Errorf("invalid proxyMode %q (want system, direct, or custom)", mode)
	}
}

func (p proxySpec) systemProxyFunc() func(*url.URL) *url.URL {
	switch p.mode {
	case "direct":
		return func(*url.URL) *url.URL { return nil }
	case "custom":
		base := *p.url
		return func(*url.URL) *url.URL {
			cp := base
			return &cp
		}
	default:
		return nil
	}
}

type stripRefererTransport struct {
	base http.RoundTripper
}

func isDisallowedRemoteHost(host string) bool {
	h := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	if h == "" || h == "localhost" || strings.HasSuffix(h, ".localhost") {
		return true
	}
	if addr, err := netip.ParseAddr(h); err == nil {
		addr = addr.Unmap()
		if addr.IsLoopback() || addr.IsPrivate() || addr.IsLinkLocalUnicast() ||
			addr.IsLinkLocalMulticast() || addr.IsMulticast() || addr.IsUnspecified() ||
			addr.IsInterfaceLocalMulticast() {
			return true
		}
	}
	return false
}

func (t stripRefererTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.URL == nil || (req.URL.Scheme != "http" && req.URL.Scheme != "https") || isDisallowedRemoteHost(req.URL.Hostname()) {
		return nil, errors.New("blocked disallowed remote host")
	}
	clone := req.Clone(req.Context())
	clone.Header.Del("Referer")
	clone.Header.Del("Cookie")
	return t.base.RoundTrip(clone)
}

// newProxiedPrivacyClient routes requests by hostname through the proxy so
// DNS resolution happens remotely on the proxy instead of via local resolver.
func newProxiedPrivacyClient(proxyFn func(*url.URL) *url.URL, timeout time.Duration) *http.Client {
	tr := &http.Transport{
		Proxy: func(req *http.Request) (*url.URL, error) {
			return proxyFn(req.URL), nil
		},
		ForceAttemptHTTP2:     false,
		MaxIdleConns:          16,
		IdleConnTimeout:       30 * time.Second,
		TLSHandshakeTimeout:   15 * time.Second,
		ResponseHeaderTimeout: 20 * time.Second,
		DisableKeepAlives:     false,
	}
	return &http.Client{
		Transport: stripRefererTransport{base: tr},
		Timeout:   timeout,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

type engineConfig struct {
	ProfileID string
	DataDir   string
	Lang      string
	Version   string
	Proxy     proxySpec
	Keyring   core.Keyring
}

type mailEngine struct {
	svc         *core.Service
	uiCtx       context.Context
	releaseLock func() error
}

func openMailEngine(ctx context.Context, cfg engineConfig) (*mailEngine, error) {
	releaseLock, err := ownerlock.Acquire(cfg.DataDir)
	if err != nil {
		return nil, fmt.Errorf("acquire data-dir lock: %w", err)
	}

	opts := core.Options{
		DataDir:        cfg.DataDir,
		AutoSync:       true,
		LabelMail:      false,
		SecurityMail:   false,
		SummarizeMail:  false,
		SystemLanguage: strings.TrimSpace(cfg.Lang),
		Keyring:        cfg.Keyring,
		SystemProxy:    cfg.Proxy.systemProxyFunc(),
		AppVersion:     cfg.Version,
	}
	if cfg.Proxy.mode == "custom" {
		opts.ImageClient = newProxiedPrivacyClient(opts.SystemProxy, 25*time.Second)
		opts.UnsubscribeClient = newProxiedPrivacyClient(opts.SystemProxy, 20*time.Second)
		opts.LookupTXT = func(context.Context, string) ([]string, error) {
			return nil, errors.New("local TXT DNS lookup disabled under custom proxy")
		}
	}

	svc, err := core.New(ctx, opts)
	if err != nil {
		_ = releaseLock()
		return nil, fmt.Errorf("init godwit core: %w", err)
	}

	uiCtx := core.WithUISession(ctx, svc)
	_ = svc.SetUIForeground(uiCtx, true)
	return &mailEngine{
		svc:         svc,
		uiCtx:       uiCtx,
		releaseLock: releaseLock,
	}, nil
}

func (e *mailEngine) close() error {
	var first error
	if e.svc != nil {
		first = e.svc.Close()
	}
	if e.releaseLock != nil {
		if err := e.releaseLock(); err != nil && first == nil {
			first = err
		}
	}
	return first
}
