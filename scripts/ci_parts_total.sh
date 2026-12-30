#!/usr/bin/env bash
#
# A SPLIT TIER'S PARTS ADD UP — the verdict jobs `db` and `instance` of
# .github/workflows/db.yml.
#
# Every part leaves a list of what reported in it. Together the lists must be the whole tier,
# each entry once:
#   db        every *.test.ts under test/unit and test/integration (listed by
#             scripts/lib/db_tier_plan.ts noteRan)
#   instance  every stage scripts/ci/instance_tier.sh names in a `took <stage>` line, which
#             is also what lists it
# The tree is the reference, not the plan the parts followed: a plan that lost something on
# the runner would agree with itself.
#
# Usage: bash scripts/ci_parts_total.sh db|instance <directory holding one list per part>

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
usage='usage: ci_parts_total.sh db|instance <directory holding one list per part>'
tier="${1:?$usage}"
lists="${2:?$usage}"
lists="$(cd "$lists" && pwd)"
cd "$REPO_ROOT"
export LC_ALL=C

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
case "$tier" in
db) find test/unit test/integration -type f -name '*.test.ts' | sort >"$work/whole" ;;
instance) sed -nE 's/^[[:space:]]+took ([a-z_]+)$/\1/p' scripts/ci/instance_tier.sh | sort >"$work/whole" ;;
*) echo "$usage" >&2; exit 2 ;;
esac
find "$lists" -type f -name 'ran*.txt' -exec cat {} + | sort >"$work/ran"
[ -s "$work/whole" ] || { echo "== ci_parts_total: RED — the $tier tier names nothing to run"; exit 1; }

if diff "$work/whole" "$work/ran" >"$work/diff"; then
	echo "== ci_parts_total: OK — $tier: $(wc -l <"$work/whole" | tr -d ' ') entries, each reported by one part"
else
	echo "== ci_parts_total: RED — $tier: '<' reported by no part, '>' reported twice or not in the tier"
	cat "$work/diff"
	exit 1
fi
