package meshclient

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"syscall"
	"time"
)

const reachTimeout = 15 * time.Second

func upError(ctx context.Context, control string, err error) error {
	if !errors.Is(err, context.DeadlineExceeded) || ctx.Err() != nil {
		return fmt.Errorf("meshclient: joining the mesh: %w", err)
	}
	why := reachControl(ctx, control)
	if why == "" {
		why = fmt.Sprintf("control server %s is reachable, but mesh handshake did not finish within 60s", hostOf(control))
	}
	return fmt.Errorf("meshclient: joining the mesh timed out: %s: %w", why, err)
}

func hostOf(control string) string {
	if u, err := url.Parse(control); err == nil && u.Host != "" {
		return u.Hostname()
	}
	return control
}

func reachControl(ctx context.Context, control string) string {
	u, err := url.Parse(control)
	if err != nil || u.Hostname() == "" {
		return fmt.Sprintf("invalid control URL %q", control)
	}
	host, port := u.Hostname(), u.Port()
	if port == "" {
		if u.Scheme == "http" {
			port = "80"
		} else {
			port = "443"
		}
	}
	ctx, cancel := context.WithTimeout(ctx, reachTimeout)
	defer cancel()
	secs := int(reachTimeout / time.Second)
	if net.ParseIP(host) == nil {
		if _, err := net.DefaultResolver.LookupHost(ctx, host); err != nil {
			if ctx.Err() != nil {
				return fmt.Sprintf("DNS lookup for %s timed out after %ds", host, secs)
			}
			return fmt.Sprintf("DNS lookup failed for %s: %v", host, err)
		}
	}
	var d net.Dialer
	c, err := d.DialContext(ctx, "tcp", net.JoinHostPort(host, port))
	if err != nil {
		var ne net.Error
		switch {
		case ctx.Err() != nil || (errors.As(err, &ne) && ne.Timeout()):
			return fmt.Sprintf("no answer from %s on port %s within %ds (check firewall/security group)", host, port, secs)
		case isRefused(err):
			return fmt.Sprintf("%s refused connection on port %s", host, port)
		default:
			return fmt.Sprintf("TCP dial to %s:%s failed: %v", host, port, err)
		}
	}
	_ = c.Close()

	keyURL := u.JoinPath("key")
	keyURL.RawQuery = "v=1"
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, keyURL.String(), nil)
	resp, err := (&http.Client{Transport: &http.Transport{Proxy: nil}}).Do(req)
	if err != nil {
		switch {
		case isCertError(err):
			return fmt.Sprintf("TLS certificate verification failed for %s: %v", host, err)
		case ctx.Err() != nil:
			return fmt.Sprintf("%s accepted TCP but sent no HTTP response within %ds", host, secs)
		default:
			return fmt.Sprintf("HTTPS request to %s failed: %v", host, err)
		}
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Sprintf("%s answered HTTP %d instead of Headscale key endpoint", host, resp.StatusCode)
	}
	return ""
}

func isCertError(err error) bool {
	var verify *tls.CertificateVerificationError
	var unknown x509.UnknownAuthorityError
	var invalid x509.CertificateInvalidError
	var host x509.HostnameError
	return errors.As(err, &verify) || errors.As(err, &unknown) || errors.As(err, &invalid) || errors.As(err, &host)
}

func isRefused(err error) bool {
	return errors.Is(err, syscall.ECONNREFUSED) || strings.Contains(strings.ToLower(err.Error()), "refused")
}
