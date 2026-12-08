---
title: Publication host init checks that the web server can reach the media directory, and installs setfacl first when it is missing
type: fixed
audience: admin
date: 2026-11-30
---
On one machine the website serves the media files from the work system's own media directory.
init checked that the publication agent's account could reach that directory, never the web
server's: under a home of mode `0750` the generated media rules would answer 404 for every
file, and nothing said so. init now judges the web server's account (`www-data`, `apache`,
`nginx`) the same way and, when a directory stops it, names that directory and prints the
`setfacl` line that grants passage to that account alone, under **needs your action**
([`account.media_web_access`](./install/publication_host_troubleshooting.md#init-account-media-web-access)).

The `setfacl` lines init prints failed with *command not found* on Debian 13 and on a minimal
Ubuntu, where the package `acl` is not installed. Where `setfacl` is missing, the first line of
those commands is now `apt install acl` (or `dnf install acl`), and the item says so first.
