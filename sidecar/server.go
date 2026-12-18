// [INPUT]: Initialized core.Service, UI session context, bearer token, dataDir, and shutdown callback.
// [OUTPUT]: Loopback HTTP server exposing /health, /rpc, /events (SSE), /media/*, and /admin/shutdown.
// [POS]: Thin JSON-RPC and media transport adapter delegating 100% of mail logic to upstream rpcbind.ExposeUI.
// [PROTOCOL]: Update this header and sidecar/CLAUDE.md when routes, auth rules, or payload limits change.
package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/godwit-email/godwit/core"
	"github.com/godwit-email/godwit/rpc"
	"github.com/godwit-email/godwit/rpcbind"
)

const (
	maxRPCBodyBytes    = 16 << 20
	maxImageServeBytes = 25 << 20
	ssePingInterval    = 25 * time.Second
)

type apiServer struct {
	svc          *core.Service
	uiCtx        context.Context
	disp         *rpc.Dispatcher
	codec        *rpc.Codec
	token        string
	extraSecrets []string
	profileID    string
	version      string
	dataDir      string
	shutdown     func()
}

func newAPIServer(
	svc *core.Service,
	uiCtx context.Context,
	token, profileID, version, dataDir string,
	shutdown func(),
	extraSecrets ...string,
) (*apiServer, error) {
	disp, err := rpc.NewDispatcher(svc, rpcbind.ExposeUI)
	if err != nil {
		return nil, fmt.Errorf("create rpc dispatcher: %w", err)
	}
	return &apiServer{
		svc:          svc,
		uiCtx:        uiCtx,
		disp:         disp,
		codec:        rpcbind.NewCodec(),
		token:        token,
		extraSecrets: extraSecrets,
		profileID:    profileID,
		version:      version,
		dataDir:      dataDir,
		shutdown:     shutdown,
	}, nil
}

func (s *apiServer) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", s.handleHealth)
	mux.HandleFunc("POST /rpc", s.requireAuth(s.handleRPC))
	mux.HandleFunc("GET /events", s.requireAuth(s.handleEvents))
	mux.HandleFunc("GET /media/image", s.requireAuth(s.handleImage))
	mux.HandleFunc("GET /media/avatar", s.requireAuth(s.handleAvatar))
	mux.HandleFunc("GET /media/attachment", s.requireAuth(s.handleAttachment))
	mux.HandleFunc("POST /media/upload", s.requireAuth(s.handleUpload))
	mux.HandleFunc("POST /admin/shutdown", s.requireAuth(s.handleShutdown))
	return mux
}

func (s *apiServer) requireAuth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		const prefix = "Bearer "
		if !strings.HasPrefix(auth, prefix) {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"ok": false, "error": "missing bearer token"})
			return
		}
		got := auth[len(prefix):]
		if subtle.ConstantTimeCompare([]byte(got), []byte(s.token)) != 1 {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"ok": false, "error": "invalid bearer token"})
			return
		}
		next(w, r)
	}
}

func (s *apiServer) redact(text string) string {
	out := s.svc.Redact(text)
	if s.token != "" {
		out = strings.ReplaceAll(out, s.token, "[redacted]")
	}
	for _, sec := range s.extraSecrets {
		if sec != "" {
			out = strings.ReplaceAll(out, sec, "[redacted]")
		}
	}
	return out
}

func (s *apiServer) callContext(reqCtx context.Context) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancel(s.uiCtx)
	stop := context.AfterFunc(reqCtx, cancel)
	return ctx, func() {
		stop()
		cancel()
	}
}

func (s *apiServer) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"version": s.version,
		"profile": s.profileID,
		"pid":     os.Getpid(),
	})
}

type rpcRequest struct {
	Method string            `json:"method"`
	Params []json.RawMessage `json:"params"`
}

type rpcWireResponse struct {
	Result json.RawMessage `json:"result"`
	Error  *rpc.WireError  `json:"error"`
}

func (s *apiServer) handleRPC(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, maxRPCBodyBytes)
	var req rpcRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"ok":    false,
			"error": map[string]any{"code": "invalid_json", "message": s.redact(err.Error())},
		})
		return
	}
	req.Method = strings.TrimSpace(req.Method)
	if req.Method == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"ok":    false,
			"error": map[string]any{"code": "invalid_request", "message": "method is required"},
		})
		return
	}
	if req.Params == nil {
		req.Params = []json.RawMessage{}
	}

	callCtx, cancel := s.callContext(r.Context())
	defer cancel()

	clientConn, serverConn := net.Pipe()
	defer clientConn.Close()
	defer serverConn.Close()
	stopPipe := context.AfterFunc(callCtx, func() {
		_ = clientConn.Close()
		_ = serverConn.Close()
	})
	defer stopPipe()

	opts := rpc.ConnOptions{
		EncodeError: func(err error) *rpc.WireError {
			we := s.codec.Encode(err, s.redact)
			if we != nil && we.Message == "" {
				we.Message = s.redact(err.Error())
			}
			return we
		},
	}

	done := make(chan struct{})
	go func() {
		defer close(done)
		defer serverConn.Close()
		_ = rpc.ServeConn(callCtx, serverConn, s.disp, opts)
	}()

	payload, err := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  req.Method,
		"params":  req.Params,
	})
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"ok":    false,
			"error": map[string]any{"code": "encode_error", "message": s.redact(err.Error())},
		})
		return
	}
	payload = append(payload, '\n')
	if _, err := clientConn.Write(payload); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{
			"ok":    false,
			"error": map[string]any{"code": "pipe_write", "message": s.redact(err.Error())},
		})
		return
	}

	line, err := bufio.NewReaderSize(clientConn, 64*1024).ReadBytes('\n')
	_ = clientConn.Close()
	cancel()
	<-done
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{
			"ok":    false,
			"error": map[string]any{"code": "pipe_read", "message": s.redact(err.Error())},
		})
		return
	}

	var wire rpcWireResponse
	if err := json.Unmarshal(line, &wire); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{
			"ok":    false,
			"error": map[string]any{"code": "decode_error", "message": s.redact(err.Error())},
		})
		return
	}
	if wire.Error != nil {
		code := "rpc_error"
		if wire.Error.Data != nil && wire.Error.Data.Code != "" {
			code = wire.Error.Data.Code
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok": false,
			"error": map[string]any{
				"code":    code,
				"rpcCode": wire.Error.Code,
				"message": s.redact(wire.Error.Message),
			},
		})
		return
	}
	if len(wire.Result) == 0 {
		wire.Result = json.RawMessage("null")
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":     true,
		"result": wire.Result,
	})
}

func (s *apiServer) handleEvents(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	_, _ = io.WriteString(w, "event: ready\ndata: {}\n\n")
	flusher.Flush()

	ch, unsub := s.svc.Subscribe()
	defer unsub()

	ticker := time.NewTicker(ssePingInterval)
	defer ticker.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-s.uiCtx.Done():
			return
		case <-ticker.C:
			if _, err := io.WriteString(w, ": ping\n\n"); err != nil {
				return
			}
			flusher.Flush()
		case ev, open := <-ch:
			if !open {
				return
			}
			raw, err := json.Marshal(ev)
			if err != nil {
				continue
			}
			if _, err := fmt.Fprintf(w, "data: %s\n\n", raw); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}

func (s *apiServer) handleImage(w http.ResponseWriter, r *http.Request) {
	rawURL := strings.TrimSpace(r.URL.Query().Get("url"))
	parsed, err := url.Parse(rawURL)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		http.Error(w, "invalid image url", http.StatusBadRequest)
		return
	}
	callCtx, cancel := s.callContext(r.Context())
	defer cancel()

	img, err := s.svc.CachedImage(callCtx, rawURL)
	if err != nil {
		http.Error(w, s.redact(err.Error()), http.StatusBadGateway)
		return
	}
	f, err := os.Open(img.Path)
	if err != nil {
		http.Error(w, "cached image unreadable", http.StatusInternalServerError)
		return
	}
	defer f.Close()

	w.Header().Set("Content-Type", imageContentType(img.Format))
	w.Header().Set("Cache-Control", "private, max-age=3600")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	_, _ = io.Copy(w, io.LimitReader(f, maxImageServeBytes))
}

func (s *apiServer) handleAvatar(w http.ResponseWriter, r *http.Request) {
	callCtx, cancel := s.callContext(r.Context())
	defer cancel()

	msgParam := strings.TrimSpace(r.URL.Query().Get("msg"))
	addrParam := strings.TrimSpace(r.URL.Query().Get("addr"))
	var (
		av  core.Avatar
		err error
	)
	if msgParam != "" {
		msgID, perr := strconv.ParseInt(msgParam, 10, 64)
		if perr != nil || msgID <= 0 {
			http.Error(w, "invalid msg id", http.StatusBadRequest)
			return
		}
		av, err = s.svc.SenderAvatar(callCtx, msgID, true)
	} else if addrParam != "" {
		av, err = s.svc.ContactAvatar(callCtx, addrParam)
	} else {
		http.Error(w, "msg or addr is required", http.StatusBadRequest)
		return
	}
	if err != nil {
		http.Error(w, s.redact(err.Error()), http.StatusBadGateway)
		return
	}
	if len(av.Data) == 0 {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	w.Header().Set("Content-Type", imageContentType(av.Format))
	w.Header().Set("Cache-Control", "private, max-age=3600")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	_, _ = w.Write(av.Data)
}

func (s *apiServer) handleAttachment(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(strings.TrimSpace(r.URL.Query().Get("id")), 10, 64)
	if err != nil || id <= 0 {
		http.Error(w, "invalid attachment id", http.StatusBadRequest)
		return
	}
	callCtx, cancel := s.callContext(r.Context())
	defer cancel()

	localPath, info, err := s.svc.GetAttachment(callCtx, id)
	if err != nil {
		http.Error(w, s.redact(err.Error()), http.StatusBadGateway)
		return
	}
	f, err := os.Open(localPath)
	if err != nil {
		http.Error(w, "attachment unreadable", http.StatusInternalServerError)
		return
	}
	defer f.Close()

	ct := strings.TrimSpace(info.ContentType)
	if ct == "" {
		ct = "application/octet-stream"
	}
	name := sanitizeFilename(info.Name())
	w.Header().Set("Content-Type", ct)
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": name}))
	w.Header().Set("X-Attachment-Filename", name)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	_, _ = io.Copy(w, f)
}

func (s *apiServer) handleUpload(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, core.MaxMessageBytes+1)
	rawName := r.Header.Get("X-Filename")
	if decoded, err := url.QueryUnescape(rawName); err == nil && decoded != "" {
		rawName = decoded
	}
	name := sanitizeFilename(rawName)
	var randBytes [12]byte
	if _, err := rand.Read(randBytes[:]); err != nil {
		http.Error(w, "random error", http.StatusInternalServerError)
		return
	}
	dir := filepath.Join(s.dataDir, "cache", "uploads", hex.EncodeToString(randBytes[:]))
	if err := os.MkdirAll(dir, 0o700); err != nil {
		http.Error(w, "create upload dir failed", http.StatusInternalServerError)
		return
	}
	dstPath := filepath.Join(dir, name)
	f, err := os.OpenFile(dstPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		http.Error(w, "create upload file failed", http.StatusInternalServerError)
		return
	}
	n, copyErr := io.Copy(f, io.LimitReader(r.Body, core.MaxMessageBytes+1))
	closeErr := f.Close()
	if copyErr != nil || closeErr != nil || n > core.MaxMessageBytes {
		_ = os.RemoveAll(dir)
		var maxErr *http.MaxBytesError
		if n > core.MaxMessageBytes || errors.As(copyErr, &maxErr) {
			http.Error(w, "attachment exceeds maximum message size", http.StatusRequestEntityTooLarge)
			return
		}
		http.Error(w, "write upload failed", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":       true,
		"path":     dstPath,
		"filename": name,
		"size":     n,
	})
}

func (s *apiServer) handleShutdown(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	if s.shutdown != nil {
		go s.shutdown()
	}
}

func imageContentType(format string) string {
	switch strings.ToLower(strings.TrimSpace(format)) {
	case "jpg", "jpeg":
		return "image/jpeg"
	case "png":
		return "image/png"
	case "gif":
		return "image/gif"
	case "webp":
		return "image/webp"
	case "svg", "svg+xml":
		return "image/svg+xml"
	case "avif":
		return "image/avif"
	case "ico", "x-icon":
		return "image/x-icon"
	case "bmp":
		return "image/bmp"
	default:
		return "application/octet-stream"
	}
}

func sanitizeFilename(raw string) string {
	s := strings.TrimSpace(raw)
	s = strings.ReplaceAll(s, "\\", "/")
	if idx := strings.LastIndex(s, "/"); idx >= 0 {
		s = s[idx+1:]
	}
	s = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f || strings.ContainsRune(`<>:"/|?*`, r) {
			return '_'
		}
		return r
	}, s)
	s = strings.Trim(s, ". ")
	if s == "" || s == "." || s == ".." {
		return "attachment"
	}
	return s
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
