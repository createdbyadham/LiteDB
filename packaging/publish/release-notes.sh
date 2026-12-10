#!/usr/bin/env bash
# Release notes for one version: its CHANGELOG.md section plus install notes.
#   release-notes.sh 2.6.2            prints the notes
# In the release workflow (GITHUB_OUTPUT set, version from the v* tag), it
# writes them to the step output `body` instead.
set -euo pipefail

version="${1:-${GITHUB_REF_NAME#v}}"
root="$(cd "$(dirname "$0")/../.." && pwd)"

# Lines after "## [<version>]" up to the next "## [" heading, trimmed.
section="$(awk -v v="$version" '
  index($0, "## [" v "]") == 1 { on = 1; next }
  on && /^## \[/ { exit }
  on { print }
' "$root/CHANGELOG.md" | tr -d '\r' | sed -e '/./,$!d' | sed -e ':a' -e '/^\n*$/{$d;N;ba' -e '}')"

if [ -z "$section" ]; then
  echo "::error::CHANGELOG.md has no section for $version." >&2
  exit 1
fi

# A table of which file to download: a release also carries the updater's
# archives and signatures, and a Mac user has to know Apple silicon from
# Intel. The names are the ones the release workflow attaches, so a bundle
# that is renamed has to be renamed here too.
# The .msi gets a note under the table, not a row: latest.json only lists the
# setup.exe, so the first in-app update of an .msi install asks to uninstall
# it and installs LiteDB per user, and agent configs still point at Program
# Files.
download="https://github.com/createdbyadham/LiteDB/releases/download/v${version}"

body="$section

### Install

| Platform | Download |
| --- | --- |
| macOS, Apple silicon | [LiteDB_${version}_aarch64.dmg](${download}/LiteDB_${version}_aarch64.dmg) |
| macOS, Intel | [LiteDB_${version}_x64.dmg](${download}/LiteDB_${version}_x64.dmg) |
| Windows | [LiteDB_${version}_x64-setup.exe](${download}/LiteDB_${version}_x64-setup.exe) |
| Linux | [AppImage](${download}/LiteDB_${version}_amd64.AppImage), [.deb](${download}/LiteDB_${version}_amd64.deb) or [.rpm](${download}/LiteDB-${version}-1.x86_64.rpm) |
| Claude Desktop extension | [litedb.mcpb](${download}/litedb.mcpb) |

Homebrew: \`brew install --cask createdbyadham/tap/litedb\`. Scoop and winget: see the [README](https://github.com/createdbyadham/LiteDB#install). The .sig and .app.tar.gz files and latest.json are for the in-app updater.

The [.msi](${download}/LiteDB_${version}_x64_en-US.msi) installs LiteDB for all users under Program Files, for managed machines. Its first in-app update asks to uninstall it and installs LiteDB for your user. Agents you set up before that still point at Program Files, so add LiteDB to them again from Settings → Agents.

The macOS app is signed and notarized by Apple. The Windows installers are not code-signed yet, so SmartScreen may warn: choose **More info**, then **Run anyway**.

Full history: [CHANGELOG.md](https://github.com/createdbyadham/LiteDB/blob/main/CHANGELOG.md)"

if [ -n "${GITHUB_OUTPUT:-}" ]; then
  {
    echo "body<<LITEDB_NOTES_EOF"
    echo "$body"
    echo "LITEDB_NOTES_EOF"
  } >> "$GITHUB_OUTPUT"
else
  echo "$body"
fi
