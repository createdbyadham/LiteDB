#!/usr/bin/env bash
# SHA-256 of a download, without saving it.
#   sha256-url.sh <url>
# FAKE_SHA256 skips the download, for trying the render scripts locally.
set -euo pipefail
url=${1:?url}
if [ -n "${FAKE_SHA256:-}" ]; then
  echo "$FAKE_SHA256"
  exit 0
fi
if command -v sha256sum >/dev/null 2>&1; then
  curl -fsSL "$url" | sha256sum | awk '{print $1}'
else
  curl -fsSL "$url" | shasum -a 256 | awk '{print $1}'
fi
