// dao-net: embedded userspace WireGuard/tsnet helper for Dao Desktop.
//
// Usage:
//   dao-net --control https://mesh.example.com --state <dir> --target dao.mesh.internal:80 \
//     --hostname <device> [--listen 127.0.0.1:0] [--authkey-stdin]
//   dao-net --control https://mesh.example.com --state <dir> --hostname <device> --logout
//
// Build with ./build-tags so the helper opens zero non-loopback listening sockets
// (all mesh traffic flows over HTTPS DERP to the server's Headscale without OS firewall prompts).
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/Joeycz/dao/mesh/meshclient"
	"tailscale.com/feature/buildfeatures"
)

func listensOutside() []string {
	var out []string
	if buildfeatures.HasUDPTransport {
		out = append(out, "UDP (ts_omit_udptransport)")
	}
	if buildfeatures.HasPortMapper {
		out = append(out, "port mapping (ts_omit_portmapper)")
	}
	if buildfeatures.HasPeerAPIServer {
		out = append(out, "peer API (ts_omit_peerapiserver)")
	}
	return out
}

func main() {
	control := flag.String("control", "", "Headscale mesh control URL (https)")
	state := flag.String("state", "", "directory storing this device's node keys")
	target := flag.String("target", "dao.mesh.internal:80", "Dao server target on mesh (host:port)")
	hostname := flag.String("hostname", "", "device hostname on mesh")
	listen := flag.String("listen", "127.0.0.1:0", "local loopback proxy listen address")
	keyStdin := flag.Bool("authkey-stdin", false, "read one-time join key from first line of stdin")
	verbose := flag.Bool("v", false, "write node diagnostics to stderr")
	logout := flag.Bool("logout", false, "expire the existing node in --state and exit")
	flag.Parse()

	if open := listensOutside(); len(open) > 0 {
		fmt.Fprintf(os.Stderr, "dao-net: missing required build tags (%s)\n", strings.Join(open, ", "))
		os.Exit(2)
	}

	logf := func(string, ...any) {}
	if *verbose {
		logf = log.Printf
	}

	if *logout {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		if err := meshclient.Logout(ctx, meshclient.Config{
			ControlURL: *control,
			StateDir:   *state,
			Hostname:   *hostname,
			Logf:       logf,
		}); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		fmt.Println("logged out")
		return
	}

	in := bufio.NewReader(os.Stdin)
	key := ""
	if *keyStdin {
		line, err := in.ReadString('\n')
		if err != nil && err != io.EOF {
			log.Fatalf("reading join key: %v", err)
		}
		key = strings.TrimSpace(line)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	// Exit cleanly as soon as parent (Electron) closes stdin or terminates.
	go func() {
		_, _ = io.Copy(io.Discard, in)
		stop()
	}()

	node, err := meshclient.Start(ctx, meshclient.Config{
		ControlURL: *control,
		AuthKey:    key,
		StateDir:   *state,
		Hostname:   *hostname,
		Target:     *target,
		Listen:     *listen,
		Logf:       logf,
	})
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	defer node.Close()

	ready := map[string]string{
		"listen": node.Addr,
		"secret": node.Secret,
		"ip":     node.IP(),
	}
	out, _ := json.Marshal(ready)
	fmt.Println(string(out))
	<-ctx.Done()
}
