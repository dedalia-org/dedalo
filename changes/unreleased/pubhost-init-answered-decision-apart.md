---
title: The publication-host init report no longer lists an answered decision as one you still need to make
type: fixed
audience: admin
date: 2026-12-01
---
When an answer was kept from an earlier run (or given with `--decide`), the report of
`provision init` still listed that question under *needs your decision*, marked *your answer*,
although the run did not ask it. Such a decision is now left out of that list and its count. It
is shown under *answered already — not asked*, with its diff and the answer with what it does.
