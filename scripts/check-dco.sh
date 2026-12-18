#!/usr/bin/env bash
# Every commit in a pull request must carry a Developer Certificate of Origin
# sign-off from its author (CONTRIBUTING.md): a "Signed-off-by:" line with the
# author's email, as `git commit -s` writes it. Merge commits and bot
# accounts are skipped.
#
#   scripts/check-dco.sh <base-sha> <head-sha>
set -euo pipefail

base=$1
head=$2
missing=0
checked=0
for sha in $(git rev-list --no-merges "$base..$head"); do
	name=$(git log -1 --format=%an "$sha")
	email=$(git log -1 --format=%ae "$sha")
	case "$name" in *"[bot]") continue ;; esac
	checked=$((checked + 1))
	if ! git log -1 --format=%B "$sha" | grep -qiE "^Signed-off-by: .*<${email//./\\.}>\s*$"; then
		echo "::error::$(git log -1 --format='%h %s' "$sha") has no 'Signed-off-by:' line for its author <$email>."
		missing=$((missing + 1))
	fi
done

if [ "$missing" -gt 0 ]; then
	echo
	echo "$missing of $checked commit(s) are not signed off. See CONTRIBUTING.md."
	echo "Fix: git rebase --signoff $base && git push --force-with-lease"
	exit 1
fi
echo "DCO: $checked commit(s) signed off."
