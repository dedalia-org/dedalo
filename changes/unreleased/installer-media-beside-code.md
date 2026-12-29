---
title: The production installer puts the media beside the code, in any folder you choose, and can serve the client from the code folder.
type: changed
audience: admin
date: 2026-12-29
---
A new production install keeps everything in its install folder: `dedalo/`, `media/`, `backups/` and `private/`. Before, the media went to `/srv/dedalo/<instance>/dedalo/media`, its path had to end in `/dedalo/media`, and the folder above it could not hold the install or the backups: a layout such as `/home/my_domain.org/{dedalo,media,backups}` was refused with "overlaps". Now the web server maps the media address to the media directory itself, so the only folder it serves is that one. The directory must still be named `media`.

`--client-source` (*Client files* on the services screen) chooses where the web server reads the client. `published`, the default, is the copy the server writes at every start, as before. `code` serves the client of the code folder directly, with no copy; it is refused where SELinux is active.

The System check now also refuses a media directory the web server could not reach, one inside a folder another site serves, and names the folder. `--abort` never deletes a media file.

Installed servers do not change place, and their media keeps working after the update. The media rules have a new version, on nginx and Apache: refresh root's copy with the command the update shows. If you wrote your nginx site by hand, refresh the copy before you remove its `root` line. See [Several instances on one host](./install/multi_instance.md) and [the installer reference](./install/installer_reference.md).
