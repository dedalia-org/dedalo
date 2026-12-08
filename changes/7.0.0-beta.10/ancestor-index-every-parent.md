---
title: Searching by a broader term now finds records filed under terms with several broader terms or deep hierarchies.
type: fixed
audience: user
date: 2026-11-30
wc: WC-2026-11-30-ancestor-index-every-parent
---
A search on a broader term also returns the records filed under its narrower terms. That only
followed a term's first broader term, and stopped after twenty levels. Records filed under a term
with two broader terms, or very deep in a hierarchy, were missing from some of those searches. All
broader terms, at any depth, now count. Existing records are corrected the next time the field
is saved.
