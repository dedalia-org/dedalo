---
title: The Docker installer names the folder the installation lives in
type: changed
audience: admin
date: 2026-12-27
---
A Docker or trial stack runs from the folder the installer was started in: its settings, certificates and local CA key are only there. With `--release`, that folder is inside the installer's cache (`~/.cache/dedalo-install`), and the manual offered to delete that cache as a leftover. The installer's last message now names the folder and warns not to clean the cache, and the manual says when it is safe.
