---
title: Publication by a project-scoped user no longer copies values from records they cannot read.
type: security
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-diffusion-hop-target-frontier
---
A user limited to some projects who published their own records also published values taken from linked records outside their projects (a portal's target names, terms and their parents). Those values are now left out of the published record, and each refused link is logged. Publication by a global administrator is unchanged.
