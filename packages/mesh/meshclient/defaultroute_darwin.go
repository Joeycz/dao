//go:build darwin || ios

package meshclient

import "tailscale.com/net/netmon"

func setDefaultRoute(ifName string) {
	if ifName != "" {
		netmon.UpdateLastKnownDefaultRouteInterface(ifName)
	}
}
