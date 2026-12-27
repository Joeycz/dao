// Package meshclient implements Dao's embedded userspace WireGuard/tsnet client.
// It joins a self-hosted Headscale control server without requiring a system Tailscale
// installation or VPN profile, and exposes a secret-gated loopback reverse proxy to
// Dao's private mesh target (e.g. dao.mesh.internal:80).
package meshclient

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"

	"tailscale.com/envknob"
	"tailscale.com/ipn"
	"tailscale.com/logtail"
	"tailscale.com/tsnet"
)

func init() {
	// Never upload diagnostic logs to Tailscale cloud servers.
	logtail.Disable()
	envknob.SetNoLogsNoSupport()
}

// SecretName is the per-start HTTP header and cookie authenticating loopback proxy requests.
const SecretName = "X-Dao-Net"

// ErrorHeader marks proxy-generated 502 responses ("unreachable", "broken", or "removed")
// so the Desktop client can distinguish tunnel failures from upstream Dao HTTP errors.
const ErrorHeader = "X-Dao-Net-Error"

// ErrRemoved indicates the coordination server deleted or expired this node.
var ErrRemoved = errors.New("meshclient: device removed from the network")

// DialTimeout bounds how long each proxy dial waits for a mesh path before returning 502 unreachable.
const DialTimeout = 8 * time.Second

// Config configures one embedded mesh node.
type Config struct {
	ControlURL string
	AuthKey    string
	StateDir   string
	Hostname   string
	Target     string
	Listen     string
	Logf       func(format string, args ...any)
}

// Node represents a live userspace tsnet node and its loopback reverse proxy.
type Node struct {
	ts          *tsnet.Server
	closed      atomic.Bool
	removed     atomic.Bool
	watchCancel context.CancelFunc
	transport   *http.Transport
	http        *http.Server
	Addr        string
	Secret      string
	target      string
}

// Start brings up the embedded tsnet node and binds the loopback-only HTTP proxy.
func Start(ctx context.Context, cfg Config) (*Node, error) {
	if cfg.ControlURL == "" || cfg.StateDir == "" || cfg.Target == "" {
		return nil, errors.New("meshclient: ControlURL, StateDir and Target are required")
	}
	if u, err := url.Parse(cfg.ControlURL); err != nil || (u.Scheme != "https" && !loopbackHTTP(u)) {
		return nil, fmt.Errorf("meshclient: control URL must be https: %q", cfg.ControlURL)
	}
	if _, _, err := net.SplitHostPort(cfg.Target); err != nil {
		return nil, fmt.Errorf("meshclient: target %q: %w", cfg.Target, err)
	}
	listen := cfg.Listen
	if listen == "" {
		listen = "127.0.0.1:0"
	}
	if h, _, err := net.SplitHostPort(listen); err != nil || !net.ParseIP(h).IsLoopback() {
		return nil, fmt.Errorf("meshclient: proxy must listen on loopback only, got %q", listen)
	}
	logf := cfg.Logf
	if logf == nil {
		logf = func(string, ...any) {}
	}
	hadState := hasNodeState(cfg.StateDir)
	ts := &tsnet.Server{
		Dir:        cfg.StateDir,
		Hostname:   cfg.Hostname,
		ControlURL: cfg.ControlURL,
		AuthKey:    cfg.AuthKey,
		Logf:       logf,
		UserLogf:   logf,
	}
	if err := upNode(ctx, ts, cfg.ControlURL, cfg.AuthKey != "", hadState); err != nil {
		_ = ts.Close()
		return nil, err
	}
	ln, err := net.Listen("tcp", listen)
	if err != nil {
		_ = ts.Close()
		return nil, err
	}
	n := &Node{
		ts:     ts,
		Addr:   ln.Addr().String(),
		Secret: newSecret(),
		target: cfg.Target,
	}
	n.http = &http.Server{Handler: n.handler(cfg.Target), ReadHeaderTimeout: 30 * time.Second}
	n.watchRemoved()
	go serve(n.http, ln, n.closed.Load, logf)
	return n, nil
}

// Logout expires the existing node stored in StateDir on the coordination server.
func Logout(ctx context.Context, cfg Config) error {
	if cfg.ControlURL == "" || cfg.StateDir == "" {
		return errors.New("meshclient: ControlURL and StateDir are required")
	}
	if u, err := url.Parse(cfg.ControlURL); err != nil || (u.Scheme != "https" && !loopbackHTTP(u)) {
		return fmt.Errorf("meshclient: control URL must be https: %q", cfg.ControlURL)
	}
	logf := cfg.Logf
	if logf == nil {
		logf = func(string, ...any) {}
	}
	ts := &tsnet.Server{
		Dir:        cfg.StateDir,
		Hostname:   cfg.Hostname,
		ControlURL: cfg.ControlURL,
		Logf:       logf,
		UserLogf:   logf,
	}
	defer ts.Close()
	lc, err := ts.LocalClient()
	if err != nil {
		return fmt.Errorf("meshclient: starting old node: %w", err)
	}
	if err := lc.Logout(ctx); err != nil {
		return fmt.Errorf("meshclient: logging old node out: %w", err)
	}
	return nil
}

// Close shuts down the loopback proxy and tsnet node cleanly.
func (n *Node) Close() error {
	n.closed.Store(true)
	if n.watchCancel != nil {
		n.watchCancel()
	}
	if n.http != nil {
		_ = n.http.Close()
	}
	if n.ts != nil {
		return n.ts.Close()
	}
	return nil
}

// IP returns this node's mesh IPv4 address if assigned.
func (n *Node) IP() string {
	if n.ts == nil {
		return ""
	}
	v4, _ := n.ts.TailscaleIPs()
	if v4.IsValid() {
		return v4.String()
	}
	return ""
}

// SetDefaultRoute updates netmon's known default interface on Apple platforms.
func SetDefaultRoute(ifName string) {
	setDefaultRoute(ifName)
}

func loopbackHTTP(u *url.URL) bool {
	ip := net.ParseIP(u.Hostname())
	return u.Scheme == "http" && ip != nil && ip.IsLoopback()
}

func newSecret() string {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}

func hasNodeState(dir string) bool {
	_, err := os.Stat(filepath.Join(dir, "tailscaled.state"))
	return err == nil
}

func upNode(ctx context.Context, ts *tsnet.Server, controlURL string, withAuthKey, hadState bool) error {
	upCtx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	var revoked atomic.Bool
	if !withAuthKey && hadState {
		lc, err := ts.LocalClient()
		if err != nil {
			return upError(ctx, controlURL, err)
		}
		watchCtx, watchCancel := context.WithCancel(upCtx)
		defer watchCancel()
		if w, err := lc.WatchIPNBus(watchCtx, ipn.NotifyInitialState); err == nil {
			go func() {
				defer w.Close()
				for {
					nt, err := w.Next()
					if err != nil {
						return
					}
					if nt.State != nil && *nt.State == ipn.NeedsLogin {
						revoked.Store(true)
						cancel()
						return
					}
					if nt.State != nil && *nt.State == ipn.Running {
						return
					}
				}
			}()
		}
	}
	if _, err := ts.Up(upCtx); err != nil {
		if revoked.Load() {
			return ErrRemoved
		}
		return upError(ctx, controlURL, err)
	}
	return nil
}

func (n *Node) watchRemoved() {
	lc, err := n.ts.LocalClient()
	if err != nil {
		return
	}
	wctx, cancel := context.WithCancel(context.Background())
	n.watchCancel = cancel
	w, err := lc.WatchIPNBus(wctx, 0)
	if err != nil {
		cancel()
		return
	}
	go func() {
		defer w.Close()
		for {
			nt, err := w.Next()
			if err != nil {
				return
			}
			if nt.State != nil && *nt.State == ipn.NeedsLogin {
				n.removed.Store(true)
				if n.transport != nil {
					n.transport.CloseIdleConnections()
				}
				return
			}
		}
	}()
}

func serve(srv *http.Server, ln net.Listener, done func() bool, logf func(string, ...any)) {
	addr := ln.Addr().String()
	for {
		err := srv.Serve(ln)
		if done() || errors.Is(err, http.ErrServerClosed) {
			return
		}
		logf("meshclient: loopback listener stopped (%v); rebinding %s", err, addr)
		wait := 50 * time.Millisecond
		for {
			time.Sleep(wait)
			if done() {
				return
			}
			if l, lerr := net.Listen("tcp", addr); lerr == nil {
				ln = l
				break
			}
			if wait < time.Second {
				wait *= 2
			}
		}
	}
}

func (n *Node) rewrite(target string) func(*httputil.ProxyRequest) {
	host, port, _ := net.SplitHostPort(target)
	origin := "http://" + host
	if port != "80" {
		origin = "http://" + target
	}
	self := "http://" + n.Addr
	targetHost := strings.TrimSuffix(target, ":80")
	return func(r *httputil.ProxyRequest) {
		r.Out.URL.Scheme = "http"
		r.Out.URL.Host = target
		r.Out.Host = targetHost
		pageHeaders(r.In.Header, r.Out.Header, self, origin)
		r.Out.Header.Del(SecretName)
		dropSecretCookie(r.Out)
		// Never allow a client to spoof Tailscale identity headers; server's tailscale serve sets them.
		for k := range r.Out.Header {
			if strings.HasPrefix(strings.ToLower(k), "tailscale-") {
				r.Out.Header.Del(k)
			}
		}
	}
}

func (n *Node) handler(target string) http.Handler {
	return n.handlerWithTransport(target, &http.Transport{
		DialContext:           n.dial,
		ForceAttemptHTTP2:     false,
		MaxIdleConns:          16,
		IdleConnTimeout:       90 * time.Second,
		ResponseHeaderTimeout: 0,
	})
}

func (n *Node) handlerWithTransport(target string, tr *http.Transport) http.Handler {
	host, port, _ := net.SplitHostPort(target)
	origin := "http://" + host
	if port != "80" {
		origin = "http://" + target
	}
	self := "http://" + n.Addr
	n.transport = tr
	rp := &httputil.ReverseProxy{
		Rewrite:       n.rewrite(target),
		Transport:     tr,
		FlushInterval: -1, // Immediate flush for SSE streams (/api/events, /api/device/channel, browser frames)
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			if n.removed.Load() {
				proxyError(w, ErrRemoved)
				return
			}
			proxyError(w, err)
		},
		ModifyResponse: func(res *http.Response) error {
			if loc := res.Header.Get("Location"); loc != "" && strings.HasPrefix(loc, origin) {
				res.Header.Set("Location", self+strings.TrimPrefix(loc, origin))
			}
			return nil
		},
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != n.Addr {
			http.Error(w, "wrong host", http.StatusMisdirectedRequest)
			return
		}
		if qs := r.URL.Query(); hasSecret(qs["dao-net"], n.Secret) {
			if !same(r.Header.Get(SecretName), n.Secret) {
				http.SetCookie(w, &http.Cookie{
					Name:     SecretName,
					Value:    n.Secret,
					Path:     "/",
					HttpOnly: true,
					SameSite: http.SameSiteStrictMode,
				})
			}
			u := *r.URL
			qs.Del("dao-net")
			u.RawQuery = qs.Encode()
			http.Redirect(w, r, u.RequestURI(), http.StatusFound)
			return
		}
		given := r.Header.Get(SecretName)
		if given == "" {
			if c, err := r.Cookie(SecretName); err == nil {
				given = c.Value
			}
		}
		if !same(given, n.Secret) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if n.removed.Load() {
			w.Header().Set(ErrorHeader, "removed")
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		rp.ServeHTTP(w, r)
	})
}

func pageHeaders(in, out http.Header, self, origin string) {
	if o := in.Get("Origin"); o == self {
		out.Set("Origin", origin)
	} else if o != "" {
		out.Set("Origin", "null")
	}
	if ref := in.Get("Referer"); strings.HasPrefix(ref, self+"/") || ref == self {
		out.Set("Referer", origin+strings.TrimPrefix(ref, self))
	}
}

type dialError struct{ err error }

func (d dialError) Error() string { return "meshclient: no connection to server: " + d.err.Error() }
func (d dialError) Unwrap() error { return d.err }

func proxyError(w http.ResponseWriter, err error) {
	kind := "broken"
	var d dialError
	if errors.Is(err, ErrRemoved) {
		kind = "removed"
	} else if errors.As(err, &d) {
		kind = "unreachable"
	}
	w.Header().Set(ErrorHeader, kind)
	w.WriteHeader(http.StatusBadGateway)
}

func (n *Node) dial(ctx context.Context, network, addr string) (net.Conn, error) {
	ctx, cancel := context.WithTimeout(ctx, DialTimeout)
	defer cancel()
	c, err := n.dialMesh(ctx, network, addr)
	if err != nil {
		return nil, dialError{err}
	}
	return c, nil
}

func (n *Node) dialMesh(ctx context.Context, network, addr string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	if net.ParseIP(host) == nil {
		ip, err := n.lookup(ctx, host)
		if err != nil {
			return nil, err
		}
		addr = net.JoinHostPort(ip, port)
	}
	return n.ts.Dial(ctx, network, addr)
}

func (n *Node) lookup(ctx context.Context, name string) (string, error) {
	lc, err := n.ts.LocalClient()
	if err != nil {
		return "", err
	}
	st, err := lc.Status(ctx)
	if err != nil {
		return "", err
	}
	if st.BackendState == "NeedsLogin" {
		n.removed.Store(true)
		return "", ErrRemoved
	}
	want := strings.TrimSuffix(strings.ToLower(name), ".")
	for _, p := range st.Peer {
		dns := strings.TrimSuffix(strings.ToLower(p.DNSName), ".")
		short, _, _ := strings.Cut(dns, ".")
		if (dns == want || short == want) && len(p.TailscaleIPs) > 0 {
			return p.TailscaleIPs[0].String(), nil
		}
	}
	return "", fmt.Errorf("meshclient: %s is not on the mesh yet", name)
}

func same(a, b string) bool {
	return len(a) == len(b) && subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

func hasSecret(values []string, secret string) bool {
	for _, v := range values {
		if v != "" && same(v, secret) {
			return true
		}
	}
	return false
}

func dropSecretCookie(r *http.Request) {
	cs := r.Cookies()
	if len(cs) == 0 {
		return
	}
	r.Header.Del("Cookie")
	for _, c := range cs {
		if c.Name != SecretName {
			r.AddCookie(c)
		}
	}
}
