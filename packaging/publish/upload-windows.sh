#!/usr/bin/env bash
# Attach the Windows installers to the draft release and point latest.json at
# the NSIS setup. When SignPath is set up they are Authenticode-signed and the
# minisign signature was made after that, so it matches the file the updater
# downloads; without it they are the build's own files and signature.
#
# It also replaces latest.json's notes, which tauri-action copies from the
# release body, with a few plain lines. Installed versions up to 2.10.0 show
# the notes as they are in a native dialog, where the release page's markdown
# and its install table would read as raw text.
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"

exe=$(find installers -type f -name '*-setup.exe' -print -quit)
sig="${exe}.sig"
if [ -z "$exe" ] || [ ! -f "$sig" ]; then
  echo "::error::NSIS installer or its updater signature is missing"
  exit 1
fi

gh release download "$TAG" --repo "$REPO" --pattern latest.json --dir .
name=$(basename "$exe")
SIG_FILE="$sig" ASSET_NAME="$name" CHANGELOG="$root/CHANGELOG.md" python3 - <<'PY'
import json, os, pathlib, re
latest = json.loads(pathlib.Path("latest.json").read_text())
signature = pathlib.Path(os.environ["SIG_FILE"]).read_text().strip()
repo, tag = os.environ["REPO"], os.environ["TAG"]
url = f"https://github.com/{repo}/releases/download/{tag}/{os.environ['ASSET_NAME']}"
latest.setdefault("platforms", {})["windows-x86_64"] = {
    "signature": signature,
    "url": url,
}

# The notes: the bold lead of up to five entries in the version's CHANGELOG
# section, each with its kind, then where the full notes are. The leading
# newline puts the list under the "Release notes:" label older versions add.
KINDS = {"Added": "New", "Changed": "Changed", "Fixed": "Fixed", "Security": "Security", "Removed": "Removed"}


def plain(text):
    return re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", text).replace("`", "").replace("**", "")


version = tag[1:] if tag.startswith("v") else tag
leads, kind, inside = [], None, False
for line in pathlib.Path(os.environ["CHANGELOG"]).read_text(encoding="utf-8").splitlines():
    if line.startswith("## ["):
        if inside:
            break
        inside = line.startswith(f"## [{version}]")
    elif inside and line.startswith("### "):
        kind = KINDS.get(line[4:].strip(), line[4:].strip())
    elif inside and kind:
        entry = re.match(r"- \*\*(.+?)\*\*(.*)", line)
        if entry:
            text = plain(entry.group(1)).strip()
            # Older entries bold a phrase, not a sentence: use the sentence.
            if not text.endswith("."):
                sentence = plain(entry.group(1) + entry.group(2)).strip().split(". ")[0].rstrip(".") + "."
                text = sentence if len(sentence) <= 120 else text
            leads.append(f"- {kind}: {text}")
shown = leads[:5]
more = f", with {len(leads) - len(shown)} more" if len(leads) > len(shown) else ""
full = f"Full notes{more}: https://github.com/{repo}/releases/tag/{tag}"
latest["notes"] = "\n" + "\n".join(shown) + "\n\n" + full if shown else full
pathlib.Path("latest.json").write_text(json.dumps(latest, indent=2) + "\n")
PY

files=("$exe" "$sig" latest.json)
while IFS= read -r msi; do
  files+=("$msi")
done < <(find installers -type f -name '*.msi' | sort)

gh release upload "$TAG" "${files[@]}" --clobber --repo "$REPO"
