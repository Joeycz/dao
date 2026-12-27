package meshclient

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestProxySecurityBoundaries(t *testing.T) {
	var gotHost, gotOrigin, gotSecretHdr, gotTailscaleHdr, gotCookie string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotHost = r.Host
		gotOrigin = r.Header.Get("Origin")
		gotSecretHdr = r.Header.Get(SecretName)
		gotTailscaleHdr = r.Header.Get("Tailscale-User-Login")
		gotCookie = r.Header.Get("Cookie")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	}))
	defer upstream.Close()

	n := &Node{Addr: "127.0.0.1:25001", Secret: "0123456789abcdef0123456789abcdef"}
	uAddr := strings.TrimPrefix(upstream.URL, "http://")
	h := n.handlerWithTransport("dao.mesh.internal:80", &http.Transport{
		DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, uAddr)
		},
	})

	// 1. Wrong Host (DNS rebinding) -> 421
	req := httptest.NewRequest(http.MethodGet, "http://evil.example/api/health", nil)
	req.Host = "evil.example"
	req.Header.Set(SecretName, n.Secret)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusMisdirectedRequest {
		t.Fatalf("expected 421 for wrong host, got %d", rec.Code)
	}

	// 2. Missing secret -> 403
	req = httptest.NewRequest(http.MethodGet, "http://127.0.0.1:25001/api/health", nil)
	req.Host = n.Addr
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 without secret, got %d", rec.Code)
	}

	// 3. First page load with ?dao-net=<secret> sets HttpOnly cookie and strips query param
	req = httptest.NewRequest(http.MethodGet, "http://127.0.0.1:25001/?dao-net="+n.Secret, nil)
	req.Host = n.Addr
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusFound || rec.Header().Get("Location") != "/" {
		t.Fatalf("expected 302 -> /, got %d %q", rec.Code, rec.Header().Get("Location"))
	}
	if len(rec.Result().Cookies()) != 1 || rec.Result().Cookies()[0].Name != SecretName {
		t.Fatalf("expected %s cookie to be set", SecretName)
	}

	// 4. Valid request rewrites Host/Origin and strips secret & spoofed Tailscale-* headers
	req = httptest.NewRequest(http.MethodPost, "http://127.0.0.1:25001/api/jobs", nil)
	req.Host = n.Addr
	req.Header.Set(SecretName, n.Secret)
	req.Header.Set("Origin", "http://127.0.0.1:25001")
	req.Header.Set("Tailscale-User-Login", "spoofed@evil.example")
	req.Header.Set("Cookie", SecretName+"="+n.Secret+"; dao_session=abc")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}
	if gotHost != "dao.mesh.internal" {
		t.Fatalf("expected upstream Host dao.mesh.internal, got %q", gotHost)
	}
	if gotOrigin != "http://dao.mesh.internal" {
		t.Fatalf("expected rewritten Origin http://dao.mesh.internal, got %q", gotOrigin)
	}
	if gotSecretHdr != "" || gotTailscaleHdr != "" {
		t.Fatalf("expected secret & Tailscale-* headers stripped, got %q %q", gotSecretHdr, gotTailscaleHdr)
	}
	if strings.Contains(gotCookie, SecretName) || !strings.Contains(gotCookie, "dao_session=abc") {
		t.Fatalf("expected only dao_session forwarded, got %q", gotCookie)
	}

	// 5. Foreign Origin becomes "null" so upstream CSRF check rejects it
	req = httptest.NewRequest(http.MethodPost, "http://127.0.0.1:25001/api/jobs", nil)
	req.Host = n.Addr
	req.Header.Set(SecretName, n.Secret)
	req.Header.Set("Origin", "http://127.0.0.1:9999")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if gotOrigin != "null" {
		t.Fatalf("expected foreign Origin rewritten to null, got %q", gotOrigin)
	}

	// 6. Removed node returns 502 with X-Dao-Net-Error: removed
	n.removed.Store(true)
	req = httptest.NewRequest(http.MethodGet, "http://127.0.0.1:25001/api/health", nil)
	req.Host = n.Addr
	req.Header.Set(SecretName, n.Secret)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadGateway || rec.Header().Get(ErrorHeader) != "removed" {
		t.Fatalf("expected 502 removed, got %d %q", rec.Code, rec.Header().Get(ErrorHeader))
	}
}
