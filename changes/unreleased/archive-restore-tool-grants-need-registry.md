---
title: Restoring profiles without the other installation's tools registry is refused instead of granting the wrong tools.
type: fixed
audience: admin
date: 2026-12-16
wc: WC-2026-12-13-archive-restore-skips-tools-registry
---
A restored profile's tool permissions follow each tool by its name, which the archive learns from
the other installation's tools registry. An archive of profiles extracted without that registry
bound each permission to the number the other installation gave the tool, so a profile could be
granted a different tool here, silently. Such an archive is now refused before anything is written,
and the refusal says to extract the tools registry together with the profiles.
