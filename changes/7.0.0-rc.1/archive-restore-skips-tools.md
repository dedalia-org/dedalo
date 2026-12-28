---
title: Restoring an archive no longer brings another installation's tools registry or tool settings.
type: changed
audience: admin
date: 2026-12-13
wc: WC-2026-12-13-archive-restore-skips-tools-registry
---
An archive that carried the tools registry or the tool configuration sections overwrote this
installation's own with those of the installation that made the archive, secrets included. An
archive restore now skips those sections, whoever runs it and whatever options are given: the
rest of the archive restores, and the restore's report lists every skipped section. This
installation's registry comes from the tools installed on it (*Maintenance → Register tools*),
and its tool settings stay its own. A restored profile keeps its tool permissions by tool, not by
the other installation's numbering: each moves to the same tool here, and one for a tool not
installed here is left out; the report counts both and names every permission it left out by
its tool's name.
