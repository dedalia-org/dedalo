---
title: Docker: an image update can no longer be requested while an update run or a destructive maintenance job is in progress.
type: fixed
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-image-request-run-door
---
On a Docker installation, **Request this update** used to be accepted while a destructive
maintenance job was running (a section or language move, a hierarchy reset, an ontology
import), while another update run was in progress, or while a failed update still waited for
its database restore. The host updater then replaced the container in the middle of that work.
The request now asks the same questions as **Update code**: it is refused, with the reason
named, until the job or run has ended — or, for a run that needs a database restore, until the
restore is done and the run is closed with `bun run update abort`.
