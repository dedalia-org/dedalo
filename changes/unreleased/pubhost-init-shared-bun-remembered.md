---
title: A guided update of a publication host that stopped halfway still updates the other sites.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
Several sites on one publication host can share one Bun. When a run of `init` installed a new Bun and stopped before the other sites were updated, the next run said that nothing shared had changed, and those sites kept the old Bun. The next run now asks about them again. If an update of yours stopped this way, run `init` again for the site it was started for.
