#!/usr/bin/env bash
# Render the Homebrew tap for one release into a directory:
#   homebrew.sh <tag> <outdir>
# writes <outdir>/Casks/litedb.rb and <outdir>/README.md. The workflow
# installs the cask from there, then pushes the directory to
# <user>/homebrew-tap, so `brew install --cask createdbyadham/tap/litedb` works.
set -euo pipefail
tag=${1:?release tag}
out=${2:?output directory}
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
version=${tag#v}
if [ "$tag" != "v${version}" ]; then
  echo "::error::Homebrew cask expects tag v<version>, got ${tag}"
  exit 1
fi

base="https://github.com/createdbyadham/LiteDB/releases/download/${tag}"
arm_sha=$(bash "$here/sha256-url.sh" "${base}/LiteDB_${version}_aarch64.dmg")
intel_sha=$(bash "$here/sha256-url.sh" "${base}/LiteDB_${version}_x64.dmg")

mkdir -p "$out/Casks"
sed \
  -e "s/SHA256_ARM/${arm_sha}/g" \
  -e "s/SHA256_INTEL/${intel_sha}/g" \
  -e "s/VERSION/${version}/g" \
  "$root/packaging/homebrew/litedb.rb" > "$out/Casks/litedb.rb"

cat > "$out/README.md" <<EOF
# Homebrew tap for LiteDB desktop

\`\`\`bash
brew install --cask createdbyadham/tap/litedb
\`\`\`

[LiteDB desktop](https://github.com/createdbyadham/LiteDB) is a database client
for SQLite, PostgreSQL, MySQL, SQL Server and Oracle where an AI agent's writes wait for you to
click Approve, and can be undone. This tap is updated by LiteDB's release
workflow; the current version is ${version}. Report problems in the
[LiteDB issues](https://github.com/createdbyadham/LiteDB/issues).
EOF
echo "Rendered Casks/litedb.rb for ${version}"
