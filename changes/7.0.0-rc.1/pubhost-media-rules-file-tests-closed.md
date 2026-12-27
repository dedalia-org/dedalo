---
title: A publication host accepts, in pushed media rules, only the file tests Dédalo itself writes.
type: security
audience: admin
date: 2026-12-23
breaking: false
---
The rules a work system pushes may test whether a publication marker exists. Before, the name tested could be built from any part of the request, so a hostile rules file could ask whether any file of the machine exists, or serve a file outside the media folder through an unusual nginx pattern. Now both Apache and nginx rules may name a request value only in the marker path, and only as a section and record number.
