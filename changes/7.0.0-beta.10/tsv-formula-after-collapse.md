---
title: Exported CSV and TSV files now also neutralize spreadsheet formulas that follow leading spaces or line breaks.
type: security
audience: user
date: 2026-12-06
wc: WC-2026-12-06-tsv-formula-after-collapse
---
A value that starts with a line break or spaces followed by `=`, `+`, `-` or `@` was written to
a TSV export as a formula a spreadsheet could run. Such values are now written with a leading
apostrophe, like every other formula-looking value, in CSV and TSV exports and in published CSV
files.
