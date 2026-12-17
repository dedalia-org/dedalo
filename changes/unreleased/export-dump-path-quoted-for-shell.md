---
title: Hierarchy and ontology exports now work in a folder whose path contains a space, and refuse a path the shell would run.
type: security
audience: admin
date: 2026-12-17
breaking: false
---
The hierarchy export (**Maintenance → Export hierarchy**) and the ontology export pass
the dump's path to `gzip` through a shell. That path was not quoted. In an export
folder whose path contains a space (for example `My Dedalo`), the shell split the path,
and the dump went to a different file, outside the export folder, which it could
overwrite. Characters such as `;`, `&` or `|` in the path were read as shell syntax.

Both exports now quote the path, so a folder with spaces or with those characters works
and nothing is written outside it. A path that contains `$`, a backtick, a quote, a
backslash or a control character is refused by name before anything runs, because
those still mean something inside quotes. A relative path is refused too.
