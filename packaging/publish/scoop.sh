#!/usr/bin/env bash
# Render the Scoop bucket for one release into a directory:
#   scoop.sh <tag> <outdir>
# writes <outdir>/bucket/litedb.json and <outdir>/README.md. The workflow
# installs the manifest from there, then pushes the directory to
# <user>/scoop-bucket.
set -euo pipefail
tag=${1:?release tag}
out=${2:?output directory}
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
version=${tag#v}
if [ "$tag" != "v${version}" ]; then
  echo "::error::Scoop manifest expects tag v<version>, got ${tag}"
  exit 1
fi

url="https://github.com/createdbyadham/LiteDB/releases/download/${tag}/LiteDB_${version}_x64-setup.exe"
hash=$(bash "$here/sha256-url.sh" "$url")

mkdir -p "$out/bucket"
VERSION="$version" HASH="$hash" URL="$url" \
TEMPLATE="$root/packaging/scoop/litedb.json" OUT="$out/bucket/litedb.json" node - <<'JS'
const fs = require('fs');
const data = JSON.parse(fs.readFileSync(process.env.TEMPLATE, 'utf8'));
data.version = process.env.VERSION;
data.architecture['64bit'].url = `${process.env.URL}#/dl.7z`;
data.architecture['64bit'].hash = process.env.HASH;
fs.writeFileSync(process.env.OUT, JSON.stringify(data, null, 4) + '\n');
JS

cat > "$out/README.md" <<EOF
# Scoop bucket for LiteDB desktop

\`\`\`powershell
scoop bucket add litedb https://github.com/createdbyadham/scoop-bucket
scoop install litedb/litedb
\`\`\`

[LiteDB desktop](https://github.com/createdbyadham/LiteDB) is a database client
for SQLite, PostgreSQL, MySQL, SQL Server and Oracle where an AI agent's writes wait for you to
click Approve, and can be undone. This bucket is updated by LiteDB's release
workflow; the current version is ${version}. Report problems in the
[LiteDB issues](https://github.com/createdbyadham/LiteDB/issues).
EOF
echo "Rendered bucket/litedb.json for ${version}"
