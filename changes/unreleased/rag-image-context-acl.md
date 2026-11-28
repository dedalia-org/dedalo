---
title: Image search no longer shows descriptive fields the user's profile hides.
type: security
audience: admin
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-rag-image-context-acl
---
Image similarity, text-to-image search and identification by image return a short description of
each object built from the section's descriptive fields (typology, period…). That description was
returned to anyone allowed to see the image, even when their profile hid one of those fields, and
a text search could match it too. A result is now returned only when the user can read every field
its description was built from. Image vectors indexed before this release are held back from every
user until their records are indexed again: run the image backfill after upgrading.
