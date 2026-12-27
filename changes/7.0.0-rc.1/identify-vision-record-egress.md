---
title: Proposals from a vision model no longer send restricted records to an external provider.
type: security
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-identify-vision-record-egress
---
The identification tool's vision proposals checked only whether the photograph could leave the server. The list of terms it sends with the photograph (up to 200 labels per criterion, each the label of a record) was sent to an external model even when those records belong to a section that is forbidden to leave the server, or when the installation never allowed record content to go to external providers. Now, for an external model, a record whose section is restricted stops the vision proposal, and a criterion whose terms include a restricted record is skipped (the reason is shown as `vocabulary_egress_restricted`). A local model is not affected.
