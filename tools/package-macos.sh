#!/usr/bin/env bash
# Packages the macOS application on CI: tools/package-macos.sh <npm script>
#
# hdiutil sporadically fails to detach the DMG staging volume on the hosted
# runners ("Resource busy"), and electron-builder retries it only once.
# Only this failure is retried. The application is already packaged, signed and
# notarized at that point, so just the DMG is built again.
set -euo pipefail

npm_script="$1"
case "$npm_script" in
  package-mac) app_path=target/mac/Cattr.app ;;
  package-mac-arm64) app_path=target/mac-arm64/Cattr.app ;;
  *)
    echo "Unknown macOS packaging script: $npm_script" >&2
    exit 1
    ;;
esac

max_attempts=3
retry_delay="${RETRY_DELAY:-15}"
log="$(mktemp)"
trap 'rm -f "$log"' EXIT

args=(run "$npm_script")

for ((attempt = 1; ; attempt++)); do
  if npm "${args[@]}" 2>&1 | tee "$log"; then
    exit 0
  fi

  if ! grep -q "hdiutil: couldn't .* - Resource busy" "$log"; then
    exit 1
  fi

  if ((attempt >= max_attempts)); then
    echo "hdiutil is still busy after $attempt attempts." >&2
    exit 1
  fi

  if [[ ! -d "$app_path" ]]; then
    echo "$app_path was not found." >&2
    exit 1
  fi

  echo "hdiutil was busy, building the DMG again in ${retry_delay}s (attempt $((attempt + 1)) of $max_attempts)."
  sleep "$retry_delay"
  args=(run "$npm_script" -- --prepackaged "$app_path")
done
