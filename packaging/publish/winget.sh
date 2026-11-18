#!/usr/bin/env bash
# Render the winget manifests for one release into a directory:
#   winget.sh <tag> <outdir>
# winget-pr.sh then submits them to microsoft/winget-pkgs.
set -euo pipefail
tag=${1:?release tag}
out=${2:?output directory}
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
version=${tag#v}
if [ "$tag" != "v${version}" ]; then
  echo "::error::winget manifests expect tag v<version>, got ${tag}"
  exit 1
fi

url="https://github.com/createdbyadham/LiteDB/releases/download/${tag}/LiteDB_${version}_x64-setup.exe"
hash=$(bash "$here/sha256-url.sh" "$url" | tr 'a-f' 'A-F')
date=$(date -u +%F)

mkdir -p "$out"
for template in "$root"/packaging/winget/*.yaml; do
  sed \
    -e "s/__VERSION__/${version}/g" \
    -e "s/__SHA256__/${hash}/g" \
    -e "s/__RELEASE_DATE__/${date}/g" \
    "$template" > "$out/$(basename "$template")"
done
echo "Rendered winget manifests for ${version}"
