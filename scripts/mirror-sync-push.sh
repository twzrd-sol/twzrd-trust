#!/usr/bin/env bash
# Commit the staged mirror files and push the bot branch, but only when the result differs from what the branch holds.
# The branch head is the SHA a gate attestation and a merge GO name. A run that rebuilds the same tree must leave it alone.
# Usage: mirror-sync-push.sh BRANCH   (run in the checkout, after the mirror files are written and `git add`ed)
# On success the last line printed is `pushed=true` or `pushed=false` (exit 0). Any git failure exits nonzero.
set -euo pipefail
branch=${1:?branch name}
remote=origin

new_tree=$(git write-tree)
old_head=""
# ls-remote exits 2 when the branch does not exist. Any other failure (network, auth) stops the run with git's message.
rc=0
git ls-remote --exit-code "$remote" "refs/heads/$branch" >/dev/null || rc=$?
if [ "$rc" -ne 0 ] && [ "$rc" -ne 2 ]; then
  echo "cannot read $remote refs/heads/$branch (git ls-remote exit $rc)" >&2
  exit "$rc"
fi
if [ "$rc" -eq 0 ]; then
  git fetch -q --depth 1 "$remote" "refs/heads/$branch"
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
  # Replace only the head this run fetched. A commit pushed between this run's fetch and its push is not overwritten.
  # A commit that was already on the branch when this run fetched it is replaced, as before.
  git push -q --force-with-lease="refs/heads/$branch:$old_head" "$remote" "HEAD:refs/heads/$branch"
else
  git push -q "$remote" "HEAD:refs/heads/$branch"
fi
echo "pushed=true"
