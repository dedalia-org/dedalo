---
title: One badly named file on a copy-mode publication host no longer stops that host's media copy.
type: fixed
audience: admin
date: 2026-11-30
wc: WC-2026-11-30-publication-agent-manifest-unaddressable-bounded
---
A file left in a copy host's media folder with a name the engine cannot address, for example one with a backslash or a line break in it or a path longer than 1024 bytes, made every media round for that host fail until someone deleted it by hand. No new publication's media reached the host, and files of withdrawn records were never removed. The publication agent now counts such a file separately as unaddressable and leaves it alone, and the engine copies and verifies everything else. However many there are, the agent reports their number and the first hundred names, and writes them to its journal (`[media.manifest] unaddressable`), so a folder full of them can no longer make the report itself too large to deliver. Remove the file on the publication machine when you find it.
