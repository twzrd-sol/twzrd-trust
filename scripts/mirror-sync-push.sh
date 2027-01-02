#!/usr/bin/env bash
# Commit the staged mirror files and push the bot branch, but only when the result differs from what the branch holds.
# The branch head is the SHA a gate attestation and a merge GO name. A run that rebuilds the same tree must leave it alone.
# Usage: mirror-sync-push.sh BRANCH   (run in the checkout, after the mirror files are written and `git add`ed)
# Prints one line: `pushed=true` or `pushed=false`. Exit 0 on both; nonzero only when git fails.
set -euo pipefail
branch=${1:?branch name}
remote=${MIRROR_SYNC_REMOTE:-origin}

new_tree=$(git write-tree)
old_head=""
if git fetch -q --depth 1 "$remote" "refs/heads/$branch" 2>/dev/null; then
  old_head=$(git rev-parse FETCH_HEAD)
  if [ "$(git rev-parse "FETCH_HEAD^{tree}")" = "$new_tree" ]; then
    echo "Branch $branch already holds this tree at $old_head; head left unchanged." >&2
    echo "pushed=false"
    exit 0
  fi
fi

git checkout -q -B "$branch"
git commit -q -F - <<'MSG'
docs: re-sync server mirror to live intel

Automated by the intel-mirror-sync workflow. The mirror omits mcp.json's build block.

Co-Authored-By: Claude Haiku 5.5 <noreply@anthropic.com>
MSG
if [ -n "$old_head" ]; then
  # Replace only the head this run looked at. A commit pushed to the branch in between is not overwritten.
  git push -q --force-with-lease="refs/heads/$branch:$old_head" "$remote" "HEAD:refs/heads/$branch"
else
  git push -q "$remote" "HEAD:refs/heads/$branch"
fi
echo "pushed=true"
