#!/usr/bin/env bash
# Build the read-only static site into ./dist (or $OUT).
#
# Used by GitHub Pages (.github/workflows/pages.yml), Vercel (vercel.json)
# and scripts/deploy-server.sh. Steps:
#   1. make sure the community data (branch `community`) is present;
#      COMMUNITY_LATEST=1 takes the newest commit of that branch instead of
#      the one pinned by the submodule
#   2. build the `railway` binary (installs Rust via rustup if cargo is
#      missing, e.g. on Vercel)
#   3. refresh the OpenStreetMap cache (real track geometry) — best effort:
#      if Overpass is down the site still works, metro lines are then drawn
#      straight between stations
#   4. railway check + railway export-static
#   5. build the WebAssembly TOML writer (wasm/) so the static site can edit,
#      preview and hand files to GitHub for a PR — best effort: without it
#      the site is view-only
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-dist}"
REPO_URL="${REPO_URL:-https://github.com/wznmickey/OpenRailwaySchool.git}"
COMMUNITY_BRANCH="${COMMUNITY_BRANCH:-community}"

log() { printf '\033[1;34m==>\033[0m %s\n' "$*"; }

# ---------------------------------------------------------------- 1. data
# A checkout that already has community data is left alone (it may be your
# working branch); only an empty submodule is initialised.
has_submodule() { [ -e .git ] && git config -f .gitmodules --get submodule.community.path >/dev/null 2>&1; }
if [ -z "$(ls -A community 2>/dev/null)" ] && has_submodule; then
  git submodule update --init community || true
fi
if [ "${COMMUNITY_LATEST:-0}" = "1" ] && has_submodule; then
  log "community: latest $COMMUNITY_BRANCH"
  git submodule update --init --remote community || true
fi
if [ -z "$(ls -A community 2>/dev/null)" ]; then
  # e.g. Vercel / tarball checkouts without submodules
  log "community: cloning $REPO_URL ($COMMUNITY_BRANCH)"
  rm -rf community
  git clone --depth 1 --branch "$COMMUNITY_BRANCH" "$REPO_URL" community
fi

# ---------------------------------------------------------------- 2. build
if ! command -v cargo >/dev/null 2>&1; then
  if [ -f "$HOME/.cargo/env" ]; then . "$HOME/.cargo/env"; fi
fi
if ! command -v cargo >/dev/null 2>&1; then
  log "installing Rust (rustup, minimal profile)"
  curl -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal
  . "$HOME/.cargo/env"
fi
log "cargo build --release"
cargo build --release --locked
BIN="${CARGO_TARGET_DIR:-target}/release/railway"

# ---------------------------------------------------------------- 3. OSM
if [ "${SKIP_OSM:-0}" != "1" ]; then
  for layer in metro rail; do
    if [ -s "cache/osm/shanghai-$layer.json" ] && [ "${OSM_REFRESH:-0}" != "1" ]; then
      log "osm: using cached $layer"
    else
      log "osm: fetching $layer"
      "$BIN" osm-fetch --layer "$layer" || echo "warning: osm-fetch $layer failed; continuing without it"
    fi
  done
fi

# ---------------------------------------------------------------- 4. site
log "railway check"
"$BIN" check
log "export-static → $OUT"
rm -rf "$OUT"
"$BIN" export-static --out "$OUT"
touch "$OUT/.nojekyll"   # GitHub Pages: serve files as-is

# ---------------------------------------------------------------- 5. wasm
build_wasm() { cargo build --release --locked --target wasm32-unknown-unknown -p railway-wasm; }
if ! build_wasm && command -v rustup >/dev/null 2>&1; then
  rustup target add wasm32-unknown-unknown && build_wasm || true
fi
WASM="${CARGO_TARGET_DIR:-target}/wasm32-unknown-unknown/release/railway_wasm.wasm"
if [ -f "$WASM" ]; then
  mkdir -p "$OUT/wasm" && cp "$WASM" "$OUT/wasm/railway.wasm"
  log "wasm editor: $(du -h "$OUT/wasm/railway.wasm" | cut -f1)"
else
  echo "warning: wasm32 build failed (NixOS: nix-shell -p lld); the static site will be view-only"
fi
log "done: $(find "$OUT" -type f | wc -l) files"
