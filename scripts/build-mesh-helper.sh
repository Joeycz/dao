#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MESH_DIR="$ROOT/packages/mesh"
OUT_DIR="$ROOT/packages/desktop/bin"
mkdir -p "$OUT_DIR"

EXT=""
if [[ "${GOOS:-$(go env GOOS)}" == "windows" ]]; then
  EXT=".exe"
fi
OUT="$OUT_DIR/dao-net${EXT}"
TAGS="$(tr -d '\r\n' < "$MESH_DIR/cmd/dao-net/build-tags")"

echo ">>> 构建 Dao 用户态私网辅助程序 ($OUT) ..."
(
  cd "$MESH_DIR"
  CGO_ENABLED=0 go build -trimpath -tags "$TAGS" -ldflags="-s -w" -o "$OUT" ./cmd/dao-net
)
chmod 755 "$OUT" 2>/dev/null || true
ls -lh "$OUT"
