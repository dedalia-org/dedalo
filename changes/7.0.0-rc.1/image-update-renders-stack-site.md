---
title: A Docker image update renders the stack's nginx site again with the new image.
type: fixed
audience: admin
date: 2026-12-17
---
The full Docker stack's nginx site (`deploy/nginx.docker.generated.conf`) was written once, at install, and no update touched it again. A stack kept the site of the release it was installed with: one installed with the media access mode off had no include of the media rules, so switching it to `private` later left every media file public while the engine said otherwise (or nginx refused to start), and the symlink hardening of 7.0.0-beta.10 never reached it.

The image update now renders the site again with the **new image** and the answers the installer recorded in `.dedalo-install/`, before it re-pins the version. A site that differs replaces the file, must pass `nginx -t`, and is served once the new engine is healthy; any failure puts the previous site back with the previous image. An identical site is not touched. A file that does not start with the installer's stamp was edited by hand: it is kept, and the update prints the command that renders this release's site. If the record in `.dedalo-install/` is gone, or lacks an answer the site needs, the update stops before anything changes (*failed / site_render_failed*). It stops the same way when `deploy/dedalo-media-rules.sh` in the checkout is an older release's, whatever site the stack serves: that script would refuse the new engine's media rules, and published media would be hidden from visitors.

The first update from a release before this one shows a failed site render as *interrupted* in the update panel (the running engine does not know the new reason yet); the updater's journal names the cause.

**Action:** update the checkout first (the update script is a host-side file), then run the image update as usual ([Docker › Upgrading](./install/docker.md#upgrading)).
