#!/bin/sh
# Install or upgrade harl (macOS, Linux).
#
#   curl -fsSL https://github.com/Jannchie/harl/releases/latest/download/install.sh | sh
#
# Also start it at login: ... | sh -s -- --service (dashboard) or --agent (collect only, for remote machines)
# Other options: --version 0.2.0  --dir ~/.local/bin
set -eu

repo=Jannchie/harl
version=latest
dir="$HOME/.harl/bin"
service=""

while [ $# -gt 0 ]; do
  case "$1" in
    --service) service=serve ;;
    --agent) service=agent ;;
    --version) version="${2#v}"; shift ;;
    --dir) dir="$2"; shift ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

case "$(uname -s)" in
  Darwin) os=apple-darwin ;;
  Linux) os=unknown-linux-gnu ;;
  *) echo "unsupported system: $(uname -s)" >&2; exit 1 ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) arch=x86_64 ;;
  arm64 | aarch64) arch=aarch64 ;;
  *) echo "unsupported architecture: $(uname -m)" >&2; exit 1 ;;
esac
asset="harl-$arch-$os.tar.gz"
if [ "$version" = latest ]; then
  base="https://github.com/$repo/releases/latest/download"
else
  base="https://github.com/$repo/releases/download/v$version"
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
echo "Downloading $base/$asset"
curl -fsSL "$base/$asset" -o "$tmp/$asset"
curl -fsSL "$base/$asset.sha256" -o "$tmp/$asset.sha256"
want=$(cut -d' ' -f1 < "$tmp/$asset.sha256")
if command -v sha256sum >/dev/null 2>&1; then got=$(sha256sum "$tmp/$asset" | cut -d' ' -f1); else got=$(shasum -a 256 "$tmp/$asset" | cut -d' ' -f1); fi
[ "$want" = "$got" ] || { echo "sha256 mismatch: $got != $want" >&2; exit 1; }
tar -xzf "$tmp/$asset" -C "$tmp"

mkdir -p "$dir"
for b in harl harlw; do
  src=$(find "$tmp" -type f -name "$b" | head -n 1)
  [ -n "$src" ] || { echo "$b not found in the archive" >&2; exit 1; }
  # Copy under a temporary name, then rename: a running old version is not disturbed
  cp "$src" "$dir/.$b.new"
  chmod 755 "$dir/.$b.new"
  mv -f "$dir/.$b.new" "$dir/$b"
done

"$dir/harl" --version
# Not on PATH yet: the hints below name the full path, so they work as printed
harl=harl
case ":$PATH:" in
  *":$dir:"*) ;;
  *)
    harl="$dir/harl"
    echo "Add $dir to PATH, e.g. in ~/.profile: export PATH=\"$dir:\$PATH\""
    ;;
esac

if [ -n "$service" ]; then
  if [ "$service" = agent ]; then "$dir/harl" service install --agent; else "$dir/harl" service install; fi
# The status line is translated: HARL_LANG=en makes it match
elif HARL_LANG=en "$dir/harl" service status 2>/dev/null | grep -q '^Running: yes'; then
  # Already started at login: restart it on the new version
  "$dir/harl" service stop && "$dir/harl" service start
else
  echo "Start at login: $harl service install (dashboard) or $harl service install --agent (collect only)"
fi
