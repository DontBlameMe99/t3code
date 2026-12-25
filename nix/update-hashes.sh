#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

update_hash() {
  local attr="$1"
  local file="$2"
  local pattern="$3"
  local output got out flags
  for _ in 1 2 3; do
    out="$(nix eval --raw ".#${attr}.outPath" 2>/dev/null || true)"
    flags=(--no-link)
    if [ -n "$out" ] && [ -e "$out" ]; then
      flags+=(--rebuild)
    fi
    if output="$(nix build ".#${attr}" "${flags[@]}" 2>&1)"; then
      return 0
    fi
    got="$(printf '%s\n' "$output" | sed -n 's/^ *got: *\(sha256-[A-Za-z0-9+/=]*\)$/\1/p' | head -n1)"
    if [ -z "$got" ]; then
      printf '%s\n' "$output" >&2
      return 1
    fi
    sed -i -E "s|${pattern} = \"sha256-[^\"]+\";|${pattern} = \"${got}\";|" "$file"
  done
  echo "could not update the ${attr} hash" >&2
  return 1
}

update_hash "packages.x86_64-linux.t3code-pnpm-deps" "nix/unwrapped.nix" "hash"
update_hash "packages.x86_64-linux.t3code-resource-monitor" "nix/resource-monitor.nix" "cargoHash"
