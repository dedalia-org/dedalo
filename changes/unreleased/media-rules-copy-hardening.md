---
title: The media rules copy refuses a missing rules file when the gate is on, and reads the instance's files as the media root's owner.
type: security
audience: admin
date: 2026-12-13
breaking: false
---
Three changes to `dedalo-media-rules.sh`, the script that renders root's copy of the media rules. At install, with the media gate on (`private` or `publication`), a missing rules file is now refused: the engine has booted by then and writes the file in every mode, so a missing file means the media tree is not mounted. Before, the install put the copy without the gate in place. Run as root, the script now reads the instance's files as the account that owns the media root, so a link the instance swaps in cannot make root open another file; a media root owned by root is refused. The web server's configuration test and reload are now bounded to 60 seconds, so one that hangs fails and the previous copies come back. See [The web server site](./install/reverse_proxy.md).
