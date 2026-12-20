#!/usr/bin/env bash
# FIXTURE of test/unit/shell_drill_native.test.ts — the drill harness proved on a script
# small enough to read in one look (test/helpers/shell_drill.ts).
#
# Replaces a live PAIR (a key and its certificate) that a reader must only ever see whole:
#   swap_pair.sh <live dir> <next dir> atomic   stage both files in a fresh generation
#                                               directory, then ONE rename flips the
#                                               `current` link to it: the single commit point
#   swap_pair.sh <live dir> <next dir> naive    rename each file into place in turn: a kill
#                                               between the two renames leaves a MIXED pair
#                                               (the planted defect the harness must catch)
# The live dir holds `current` → a generation directory with `key` and `crt`.
set -euo pipefail

live="$1"
next="$2"
mode="${3:-atomic}"

if [ "$mode" = naive ]; then
	cp "$next/key" "$live/current/key.new"
	mv -f "$live/current/key.new" "$live/current/key"
	cp "$next/crt" "$live/current/crt.new"
	mv -f "$live/current/crt.new" "$live/current/crt"
	exit 0
fi

generation="gen.$$"
mkdir "$live/$generation"
cp "$next/key" "$live/$generation/key"
cp "$next/crt" "$live/$generation/crt"
ln -s "$generation" "$live/current.next"
# The commit point: rename(2) of a link over a link. GNU mv says -T, BSD mv -h, for
# "replace the link itself, never move into the directory it points at".
if [ "$(uname -s)" = Linux ]; then
	mv -fT "$live/current.next" "$live/current"
else
	mv -fh "$live/current.next" "$live/current"
fi
