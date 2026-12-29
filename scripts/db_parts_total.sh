#!/usr/bin/env bash
#
# THE DB TIER'S PARTS ADD UP — the last job of .github/workflows/db.yml.
#
# Every part leaves the list of unit-tier files that reported in it (scripts/lib/
# db_tier_plan.ts noteRan). Together they must be every *.test.ts under test/unit and
# test/integration, each once. The disk is the reference, not the plan the parts followed:
# a plan that lost a file on the runner would agree with itself.
#
# Usage: bash scripts/db_parts_total.sh <directory holding one list per part>

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
lists="${1:?usage: db_parts_total.sh <directory holding one list per part>}"
lists="$(cd "$lists" && pwd)"
cd "$REPO_ROOT"
export LC_ALL=C

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
find test/unit test/integration -type f -name '*.test.ts' | sort >"$work/disk"
find "$lists" -type f -name 'ran*.txt' -exec cat {} + | sort >"$work/ran"
[ -s "$work/disk" ] || { echo "== db_parts_total: RED — no test file on disk"; exit 1; }

if diff "$work/disk" "$work/ran" >"$work/diff"; then
	echo "== db_parts_total: OK — $(wc -l <"$work/disk" | tr -d ' ') files, each reported by one part"
else
	echo "== db_parts_total: RED — '<' reported by no part, '>' reported twice or not on disk"
	cat "$work/diff"
	exit 1
fi
