#!/usr/bin/env bash
#
# THE DOCKER LEG of the shipped stacks (RDA-1514, owner ruling): the nginx service's own
# command run in its pinned image, and `docker compose config` over the trial stack
# (test/unit/install_stack_nginx_native.test.ts), and the media root's mode in the image,
# the Dockerfile's own RUN on its own base (install_stack_steps_native, RDA-1580).
#
# Every CI tier runs INSIDE the CI image, which has no Docker: there those cases skip,
# and a skip is a green run that measured nothing. ci.yml's `docker_stack` job runs this
# on the bare runner, whose Docker answers, and A SKIP IS RED here.
#
# NOT a scripts/ci tier root: tier_wiring_tripwire executes those with a stubbed `bun`
# but the machine's own `docker`. ci_workflow_tripwire executes this one, both stubbed.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/ci/hosted_env.sh

# Every test file with a Docker-only case is named here, or declared local-only with its
# reason in tier_wiring_tripwire (DOCKER_CASES_LOCAL_ONLY).
TESTS=(test/unit/install_stack_nginx_native.test.ts test/unit/install_stack_steps_native.test.ts)

images="$(grep -hoE 'nginx:[^ ]+@sha256:[0-9a-f]{64}' docker-compose.yml docker-compose.simple.yml | sort -u)"
base="$(sed -n 's/^FROM \([^ ]*@sha256:[0-9a-f]\{64\}\).*/\1/p' Dockerfile | head -n 1)"
[ -n "$base" ] || { echo "docker stack: the Dockerfile's base image has no digest to pull" >&2; exit 1; }
images="$images $base"
for image in $images; do docker pull "$image"; done

report="$(mktemp "${TMPDIR:-/tmp}/dedalo_docker_stack_XXXXXX")"
trap 'rm -f "$report"; drop_ci_run_tmp' EXIT
# --timeout=300000 is a LITERAL COPY of TEST_TIMEOUT_MS in scripts/lib/test_flags.ts.
bun test --timeout=300000 "${TESTS[@]}" --reporter=junit --reporter-outfile="$report"

# <testsuites name="bun test" tests="N" … skipped="N" …>: the totals of the run.
totals="$(grep -m1 '<testsuites ' "$report" || true)"
count() { sed -n "s/.* $1=\"\([0-9]*\)\".*/\1/p" <<<"$totals"; }
tests="$(count tests)"
skipped="$(count skipped)"
if [ "${tests:-0}" -eq 0 ] || [ "${skipped:-1}" -ne 0 ]; then
	echo "docker stack: NOT MEASURED — ${TESTS[*]} ran ${tests:-no} tests and skipped ${skipped:-an unknown number}; this gate exists to run every one" >&2
	exit 1
fi
echo "docker stack: $tests tests, none skipped"
