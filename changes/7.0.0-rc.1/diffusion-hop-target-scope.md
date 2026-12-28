---
title: Publication by a project-scoped user no longer copies values from records they cannot read.
type: security
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-diffusion-hop-target-frontier
---
A user limited to some projects who published their own records also published values taken from linked records outside their projects (a portal's target names, terms and their parents). Those values are now left out of the published record, and each refused link is logged. Publication by a global administrator is unchanged. The same now holds for the image glyphs (svg) placed inside a published text and for the references of a v5-style text: a glyph, a referenced record, a person or a note outside the user's projects is published without its link (the tag stays, its record address is left empty) — in every published text, whether or not the field renders its tags.
