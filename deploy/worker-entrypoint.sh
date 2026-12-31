#!/usr/bin/env bash
set -euo pipefail

# Unified Dao Workstation entrypoint:
# Supervises sandbox-worker (Unix socket exec), Xvfb, socat CDP bridge, and Chromium
# inside a single non-root container sharing /workspace and /workspace/downloads.

mkdir -p /workspace/downloads /tmp/.X11-unix
chmod 1777 /tmp/.X11-unix 2>/dev/null || true
rm -f /profile/SingletonLock /profile/SingletonSocket /profile/SingletonCookie

# Trim overgrown Chromium HTTP/code/shader caches on startup while strictly preserving
# Cookies, Login Data, Local Storage, IndexedDB, Preferences, and active sessions.
DAO_BROWSER_DISK_CACHE_BYTES=${DAO_BROWSER_DISK_CACHE_BYTES:-104857600}
DAO_BROWSER_MEDIA_CACHE_BYTES=${DAO_BROWSER_MEDIA_CACHE_BYTES:-52428800}
DAO_BROWSER_CACHE_TRIM_KB=${DAO_BROWSER_CACHE_TRIM_KB:-153600}
for cache_dir in \
  /profile/Default/Cache \
  "/profile/Default/Code Cache" \
  /profile/Default/GPUCache \
  /profile/GrShaderCache \
  /profile/ShaderCache \
  /profile/GraphiteDawnCache; do
  if [ -d "$cache_dir" ] && [ ! -L "$cache_dir" ]; then
    size_kb=$(du -sk "$cache_dir" 2>/dev/null | awk '{print $1}' || echo 0)
    if [ "${size_kb:-0}" -gt "$DAO_BROWSER_CACHE_TRIM_KB" ]; then
      rm -rf "$cache_dir" 2>/dev/null || true
    fi
  fi
done

VER=$(chromium --version 2>/dev/null | sed -n 's/.*Chromium \([0-9]*\)\..*/\1/p' || true)
VER=${VER:-136}
UA=${DAO_BROWSER_UA:-"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${VER}.0.0.0 Safari/537.36"}

STOPPING=0
CLEANED=0
SOCAT_LOOP_PID=""
XVFB_LOOP_PID=""
CHROME_LOOP_PID=""
WORKER_PID=""

cleanup() {
  if [ "$CLEANED" = "1" ]; then return; fi
  CLEANED=1
  STOPPING=1
  [ -n "$WORKER_PID" ] && kill -TERM "$WORKER_PID" 2>/dev/null || true
  [ -n "$CHROME_LOOP_PID" ] && kill -TERM "$CHROME_LOOP_PID" 2>/dev/null || true
  [ -n "$SOCAT_LOOP_PID" ] && kill -TERM "$SOCAT_LOOP_PID" 2>/dev/null || true
  [ -n "$XVFB_LOOP_PID" ] && kill -TERM "$XVFB_LOOP_PID" 2>/dev/null || true
  pkill -TERM -f 'chromium.*--remote-debugging-port=9223' 2>/dev/null || true
  pkill -TERM -f 'socat TCP-LISTEN:9222' 2>/dev/null || true
  pkill -TERM -f 'Xvfb :99' 2>/dev/null || true
  wait 2>/dev/null || true
}
trap 'cleanup; exit 143' TERM
trap 'cleanup; exit 130' INT
trap cleanup EXIT

# Chromium 136+ hard-binds --remote-debugging-port to 127.0.0.1 even when --remote-debugging-address=0.0.0.0
# is passed. Supervise socat bridge 0.0.0.0:9222 -> 127.0.0.1:9223 so transient exits auto-recover.
(
  trap 'exit 0' TERM INT
  while [ "$STOPPING" = "0" ]; do
    socat TCP-LISTEN:9222,bind=0.0.0.0,fork,reuseaddr TCP:127.0.0.1:9223 >/dev/null 2>&1 || true
    sleep 0.5
  done
) &
SOCAT_LOOP_PID=$!

COMMON_ARGS=(
  --no-sandbox
  --disable-dev-shm-usage
  --no-first-run
  --no-default-browser-check
  --password-store=basic
  --disable-background-networking
  --disable-sync
  --disable-smooth-scrolling
  --disable-blink-features=AutomationControlled
  --use-angle=swiftshader
  --enable-unsafe-swiftshader
  --window-size=1280,800
  --disk-cache-size="$DAO_BROWSER_DISK_CACHE_BYTES"
  --media-cache-size="$DAO_BROWSER_MEDIA_CACHE_BYTES"
  --user-data-dir=/profile
  --remote-debugging-port=9223
  --remote-allow-origins=*
  --user-agent="$UA"
)

if [ "${DAO_BROWSER_HEADED:-1}" = "1" ] && command -v Xvfb >/dev/null 2>&1; then
  (
    trap 'exit 0' TERM INT
    while [ "$STOPPING" = "0" ]; do
      rm -f /tmp/.X99-lock
      Xvfb :99 -screen 0 1280x800x24 -nolisten tcp >/dev/null 2>&1 || true
      sleep 0.5
    done
  ) &
  XVFB_LOOP_PID=$!
  export DISPLAY=:99
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
    [ -S /tmp/.X11-unix/X99 ] && break
    sleep 0.2
  done
  MODE_ARGS=(--hide-scrollbars --disable-infobars --disable-background-timer-throttling --disable-renderer-backgrounding)
else
  MODE_ARGS=(--headless=new --disable-gpu)
fi

(
  trap 'exit 0' TERM INT
  while [ "$STOPPING" = "0" ]; do
    rm -f /profile/SingletonLock /profile/SingletonSocket /profile/SingletonCookie
    chromium "${COMMON_ARGS[@]}" "${MODE_ARGS[@]}" about:blank >/dev/null 2>&1 || true
    sleep 1.5
  done
) &
CHROME_LOOP_PID=$!

node packages/server/sandbox-worker.ts &
WORKER_PID=$!
set +e
wait "$WORKER_PID"
EXIT_CODE=$?
set -e
cleanup
exit "$EXIT_CODE"
