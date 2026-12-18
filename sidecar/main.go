// [INPUT]: CLI flags (--profile, --data-dir, --lang) plus one stdin JSON init line ({token, proxyMode, proxyUrl}).
// [OUTPUT]: Single stdout ready-line JSON ({port, version, profile, pid}) followed by loopback HTTP service lifetime.
// [POS]: Thin desktop process entrypoint for godwit-maild; secrets arrive via stdin and never via argv or env.
// [PROTOCOL]: Update this header and sidecar/CLAUDE.md when CLI flags, stdin init schema, or ready-line schema change.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

var buildVersion = "dev"

type stdinInit struct {
	Token     string `json:"token"`
	ProxyMode string `json:"proxyMode"`
	ProxyURL  string `json:"proxyUrl"`
}

func applyProxyEnv(spec proxySpec) {
	if spec.mode == "system" {
		return
	}
	// Clear inherited proxy env vars; custom proxies are routed strictly through core.Options.SystemProxy
	// so proxy credentials never enter the process environment.
	for _, k := range []string{
		"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
		"http_proxy", "https_proxy", "all_proxy", "no_proxy",
	} {
		_ = os.Unsetenv(k)
	}
}

func validateProfileID(id string) (string, error) {
	s := strings.TrimSpace(id)
	if s == "" || len(s) > 64 {
		return "", errors.New("profile must be 1-64 characters")
	}
	for _, r := range s {
		ok := (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_'
		if !ok {
			return "", fmt.Errorf("profile contains disallowed character %q", r)
		}
	}
	return s, nil
}

func readStdinInit(reader *bufio.Reader) (stdinInit, error) {
	line, err := reader.ReadBytes('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		return stdinInit{}, fmt.Errorf("read init line from stdin: %w", err)
	}
	trimmed := strings.TrimSpace(string(line))
	if trimmed == "" {
		return stdinInit{}, errors.New("missing JSON init line on stdin")
	}
	var init stdinInit
	if err := json.Unmarshal([]byte(trimmed), &init); err != nil {
		return stdinInit{}, fmt.Errorf("parse stdin init JSON: %w", err)
	}
	init.Token = strings.TrimSpace(init.Token)
	if len(init.Token) < 32 {
		return stdinInit{}, errors.New("init token must be at least 32 characters")
	}
	return init, nil
}

func run() error {
	profileFlag := flag.String("profile", "default", "isolated mail profile id")
	dataDirFlag := flag.String("data-dir", "", "persistent data directory for this profile")
	langFlag := flag.String("lang", "zh-CN", "system language BCP 47 tag")
	flag.Parse()

	slog.SetDefault(slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelWarn})))

	profileID, err := validateProfileID(*profileFlag)
	if err != nil {
		return err
	}
	dataDir := strings.TrimSpace(*dataDirFlag)
	if dataDir == "" {
		return errors.New("data-dir is required")
	}
	dataDir, err = filepath.Abs(dataDir)
	if err != nil {
		return fmt.Errorf("resolve data-dir: %w", err)
	}

	stdinReader := bufio.NewReader(io.LimitReader(os.Stdin, 64*1024))
	initCfg, err := readStdinInit(stdinReader)
	if err != nil {
		return err
	}
	proxy, err := parseProxyOption(initCfg.ProxyMode, initCfg.ProxyURL)
	if err != nil {
		return err
	}
	applyProxyEnv(proxy)

	rootCtx, stopSignals := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stopSignals()

	ctx, cancel := context.WithCancel(rootCtx)
	defer cancel()

	// Exit cleanly when the parent closes stdin (including parent crash or kill).
	go func() {
		_, _ = io.Copy(io.Discard, os.Stdin)
		cancel()
	}()

	var extraSecrets []string
	if proxy.url != nil && proxy.url.User != nil {
		if pw, ok := proxy.url.User.Password(); ok && pw != "" {
			extraSecrets = append(extraSecrets, pw)
		}
		if raw := proxy.url.String(); raw != "" {
			extraSecrets = append(extraSecrets, raw)
		}
	}
	redactErr := func(err error) error {
		if err == nil {
			return nil
		}
		msg := strings.ReplaceAll(err.Error(), initCfg.Token, "[redacted]")
		for _, sec := range extraSecrets {
			msg = strings.ReplaceAll(msg, sec, "[redacted]")
		}
		return errors.New(msg)
	}

	eng, err := openMailEngine(ctx, engineConfig{
		ProfileID: profileID,
		DataDir:   dataDir,
		Lang:      *langFlag,
		Version:   buildVersion,
		Proxy:     proxy,
		Keyring:   newNamespacedKeyring(profileID),
	})
	if err != nil {
		return redactErr(err)
	}
	defer func() { _ = eng.close() }()

	api, err := newAPIServer(eng.svc, eng.uiCtx, initCfg.Token, profileID, buildVersion, dataDir, cancel, extraSecrets...)
	if err != nil {
		return redactErr(err)
	}

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return fmt.Errorf("listen loopback: %w", err)
	}
	defer func() { _ = ln.Close() }()

	port := ln.Addr().(*net.TCPAddr).Port
	srv := &http.Server{
		Handler:           api.handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	errCh := make(chan error, 1)
	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
		close(errCh)
	}()

	readyLine, err := json.Marshal(map[string]any{
		"port":    port,
		"version": buildVersion,
		"profile": profileID,
		"pid":     os.Getpid(),
	})
	if err != nil {
		return err
	}
	if _, err := fmt.Fprintln(os.Stdout, string(readyLine)); err != nil {
		return err
	}

	select {
	case <-ctx.Done():
	case err := <-errCh:
		if err != nil {
			return err
		}
	}

	shutCtx, shutCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer shutCancel()
	_ = srv.Shutdown(shutCtx)
	return nil
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintf(os.Stderr, "godwit-maild: %v\n", err)
		os.Exit(1)
	}
}
