---
title: On macOS, the publication-host provisioner refuses a rename whose source folder was swapped mid-rename.
type: security
audience: developer
date: 2026-12-06
wc: WC-2026-12-06-pinned-rename-macos-window
---
On Linux the provisioner moves a file between two folders through the source folder it already
holds open, so nothing can redirect it. macOS has no such route. There, the provisioner now
checks after the move that the entry it moved is the one it read, through the folder it holds
open, before the move, and stops with an error naming the destination when it is not, including
when the folder was swapped and then swapped back. A swap in that short window is detected, not
prevented: this is a recorded limit of the macOS development path, never a production host.
