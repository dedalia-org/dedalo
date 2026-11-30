---
title: Two installer runs at once on a fapolicyd server no longer break each other.
type: fixed
audience: admin
date: 2026-11-30
---
On a server running fapolicyd (RHEL), `install.sh` writes `40-dedalo-installer.rules` so its own
Bun may run, and removes it when it ends. When a second `install.sh` ran while the first was
still installing, the second removed that file as it ended, and the first then failed part-way
with *Operation not permitted*. Each run now marks that it is using the file, and only the last
run to end removes it. The run that ends first says it left the file in place.
The file names each run's own folders, so a second run from another checkout, cache or owner no
longer replaces them while the first run still installs (the first run's Bun then lost its own
release, *Operation not permitted*): that second run is now refused and says why. Run it again once
the first has ended.
Two runs started at the same moment, on a file left by a run that was killed, are no longer refused:
a run counts as using the file only once the file holds its folders.
A run that starts while another is ending now waits for that run to finish removing the file, instead
of being refused and leaving the file behind on the server.
A run that has to wait for another one now says so, and waits a bounded time for each run ahead of
it: if one run's fapolicyd restart never ends, the waiting run stops and names that run instead of
hanging silently. Ctrl-C now stops a run at once while fapolicyd restarts.
