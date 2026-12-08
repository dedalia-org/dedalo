---
title: A drawing or image tag in a text field no longer reveals another record's media path
type: security
audience: admin
date: 2026-11-30
wc: WC-2026-11-30-tag-locator-read-door
---
An image or drawing tag inside a text field points at another record's media file. The server built
that file's address for any logged-in user, from the other record's data (its image identifier and
folder), without checking that the user may read that record. Now the user must be able to read the
record and its image field; otherwise the tag answers as if the file did not exist.
