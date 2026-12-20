#!/usr/bin/env bash
# Deploy to your own server over SSH.
#
#   scripts/deploy-server.sh static user@host:/var/www/openrailwayschool
#       Build the read-only static site locally (scripts/build-site.sh) and
#       rsync it; serve it with any web server (deploy/server/nginx.conf).
#
#   scripts/deploy-server.sh app user@host[:/srv/openrailwayschool]
#       Run the full `railway serve` (editor + API) on the server:
#       rsync the source + data, build there (needs cargo and a C compiler on
#       the server; binaries built on NixOS do not run on other distros),
#       then restart the systemd unit (deploy/server/railway.service).
#       Use `--read-only` in the unit for a public site where visitors can
#       edit and download but not write.
set -euo pipefail
cd "$(dirname "$0")/.."

mode="${1:-}"
target="${2:-}"
if [ -z "$mode" ] || [ -z "$target" ]; then
  sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'
  exit 2
fi

case "$mode" in
  static)
    scripts/build-site.sh
    rsync -az --delete dist/ "${target%/}/"
    echo "deployed static site to $target"
    ;;
  app)
    host="${target%%:*}"
    dir="${target#*:}"
    [ "$dir" = "$target" ] && dir=/srv/openrailwayschool
    [ -n "$(ls -A community 2>/dev/null)" ] || git submodule update --init community
    rsync -az --delete \
      --exclude /target --exclude /dist --exclude /.git --exclude /community/.git \
      ./ "$host:$dir/"
    ssh "$host" "cd '$dir' && cargo build --release --locked && (sudo systemctl restart openrailwayschool || echo 'systemd unit not installed yet: see deploy/server/railway.service')"
    echo "deployed app to $host:$dir"
    ;;
  *)
    echo "unknown mode $mode (static | app)" >&2
    exit 2
    ;;
esac
