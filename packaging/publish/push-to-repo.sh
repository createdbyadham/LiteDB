#!/usr/bin/env bash
# Copy a directory into a repo owned by the GitHub user of GH_TOKEN and push
# it to the default branch. Creates the repo, public, the first time.
#
#   push-to-repo.sh <name> <description> <srcdir> <commit message>
#
# Used for the Homebrew tap (<user>/homebrew-tap) and the Scoop bucket
# (<user>/scoop-bucket). Homebrew's and Scoop's main repos only take apps with
# hundreds of stars, so LiteDB is served from its own until then.
set -euo pipefail

name=$1
description=$2
src=$(cd "$3" && pwd)
message=$4

gh auth setup-git
login=$(gh api user --jq .login)
repo="${login}/${name}"

if ! gh repo view "$repo" >/dev/null 2>&1; then
  gh repo create "$repo" --public --description "$description" --add-readme
fi

work=$(mktemp -d)
gh repo clone "$repo" "$work" -- --depth 1
cp -R "$src"/. "$work"/
cd "$work"
git add -A

if git diff --cached --quiet; then
  echo "No changes for ${repo}"
  exit 0
fi

export GIT_AUTHOR_NAME="Adham Ehab"
export GIT_AUTHOR_EMAIL="createdbyadham@gmail.com"
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME"
export GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
git commit -m "$message"
git push origin HEAD
echo "Pushed ${repo}"
