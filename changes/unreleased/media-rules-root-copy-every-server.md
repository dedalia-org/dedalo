---
title: Apache sites no longer read the instance's `.htaccess`; both web servers include root's own copy of the media rules.
type: security
audience: admin
date: 2026-12-11
---
The media access rules the engine generates live in `MEDIA_PATH`, a folder the instance user writes. An Apache site used to read the generated `.htaccess` from there, so a file the web-facing engine wrote changed Apache's behaviour for the media tree (and, with the override list the site allowed, could switch CGI back on). Every Apache site now has `AllowOverride None` everywhere and includes root's own copy of the rules, which `dedalo-media-rules.sh --apache` renders into `/etc/apache2/dedalo/<instance>/` (`/etc/httpd/dedalo/<instance>/` on the RHEL family), as nginx sites already did. The script accepts a generated file only when it is this release's rules with the engine's values in their fixed form, and `MEDIA_HTACCESS_ADDONS` only in the engine's own closed grammar, judged again by the script.

The site now includes the copy whatever the media access mode: with the gate off the copy holds the hardening alone. **After changing the media access mode, refresh the copy as root and reload the web server**, on Apache too (the command is in [Production › Changing the media access mode](./install/production.md#changing-the-media-access-mode)). An existing install gets the new site with `--refresh-units`, on Apache and on nginx. On an nginx host where no instance included the media map yet (all installed with the gate off), the same run also writes the host-wide `/etc/nginx/conf.d/dedalo-00-media-map.conf`, which the rules need. The Docker full stack's nginx also includes the engine's rule files in every mode now; with the gate off they hold the hardening alone.

A refresh of a running instance (`--refresh-units`, or the command printed on Done) refuses when the engine's rule file is missing and keeps the current copy: it no longer installs the rules without the access gate.
