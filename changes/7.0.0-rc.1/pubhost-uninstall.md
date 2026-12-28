---
title: A publication host can be uninstalled with one command.
type: added
audience: admin
date: 2026-12-24
breaking: false
---
Taking the publication agent off a server, or cleaning up after an install that failed half way, was a list of
commands to work out by hand. `install.sh <instance> uninstall` now stops the services and removes the files, the API's
process pool, the lines in the virtual host and the accounts of that instance. It lists everything first and asks. It
never removes a file it did not write, nor a published database or media, which it names. It can be run again after
a run that stopped. See [Uninstalling a publication host](./install/publication_host_operations.md#uninstall).
