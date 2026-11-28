#!/usr/bin/env bash
# Open (or update) the pull request that adds one LiteDB version to
# microsoft/winget-pkgs, from the fork owned by the GitHub user of GH_TOKEN
# (a classic token with public_repo).
#
#   winget-pr.sh <version> <dir with the rendered manifests>
#
# Works for the first submission as well as updates, through the API, so the
# runner never clones winget-pkgs. The first pull request from an account asks
# for Microsoft's CLA: reply to the bot once.
set -euo pipefail
version=${1:?version}
dir=${2:?manifest directory}

upstream=microsoft/winget-pkgs
id=AdhamEhab.LiteDB
path="manifests/a/AdhamEhab/LiteDB"
branch="${id}-${version}"

login=$(gh api user --jq .login)
fork="${login}/winget-pkgs"

if gh api "repos/${upstream}/contents/${path}/${version}" >/dev/null 2>&1; then
  echo "${id} ${version} is already in ${upstream}"
  exit 0
fi
if gh api "repos/${upstream}/contents/${path}" >/dev/null 2>&1; then
  title="New version: ${id} version ${version}"
else
  title="New package: ${id} version ${version}"
fi

if ! gh repo view "$fork" >/dev/null 2>&1; then
  gh repo fork "$upstream" --clone=false --default-branch-only
  for _ in $(seq 1 30); do
    gh repo view "$fork" >/dev/null 2>&1 && break
    sleep 10
  done
fi

# Bring the fork's master up to date, then start the branch from upstream's.
gh api -X POST "repos/${fork}/merge-upstream" -f branch=master >/dev/null 2>&1 || true
base=$(gh api "repos/${upstream}/git/ref/heads/master" --jq .object.sha)
# One commit with every file, and only then move the branch. Resetting the
# branch first would leave an open pull request empty, and GitHub closes it.
files=()
for file in "$dir"/*.yaml; do
  # Only -f here: gh sends every -f before any -F, which would mix up the
  # files. The x keeps the trailing newline that $( ) strips.
  content=$(cat "$file"; printf x)
  files+=(
    -f "tree[][path]=${path}/${version}/$(basename "$file")"
    -f "tree[][mode]=100644"
    -f "tree[][type]=blob"
    -f "tree[][content]=${content%x}"
  )
done
base_tree=$(gh api "repos/${fork}/git/commits/${base}" --jq .tree.sha)
tree=$(gh api -X POST "repos/${fork}/git/trees" -f base_tree="$base_tree" "${files[@]}" --jq .sha)
commit=$(gh api -X POST "repos/${fork}/git/commits" \
  -f message="$title" -f tree="$tree" -f "parents[]=${base}" --jq .sha)

if gh api "repos/${fork}/git/ref/heads/${branch}" >/dev/null 2>&1; then
  gh api -X PATCH "repos/${fork}/git/refs/heads/${branch}" -f sha="$commit" -F force=true >/dev/null
else
  gh api -X POST "repos/${fork}/git/refs" -f ref="refs/heads/${branch}" -f sha="$commit" >/dev/null
fi

existing=$(gh pr list --repo "$upstream" --author "$login" --state open \
  --json number,headRefName --jq ".[] | select(.headRefName == \"${branch}\") | .number" | head -n 1)
if [ -n "$existing" ]; then
  echo "Updated ${upstream}#${existing}"
  exit 0
fi

gh pr create --repo "$upstream" --head "${login}:${branch}" --base master --title "$title" --body "$(cat <<EOF
${title}

Submitted by LiteDB's release workflow. The installer is the per-user NSIS
installer from the GitHub release:

- https://github.com/createdbyadham/LiteDB/releases/tag/v${version}
EOF
)"
