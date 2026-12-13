---
title: A publication site on the same Apache server serves shared media through the work instance's own backend.
type: fixed
audience: admin
date: 2026-12-13
---
Since each Apache instance runs its own web backend, the server's Apache account can no longer read an instance's media, so a publication site on the same machine sharing that media directory could not serve it. Now the instance's backend has a second, publication-only part, reached only under the reserved name `publication-media.dedalo.invalid`, which serves nothing but the media rules the publication agent applies there (published files, public qualities). `provision init` finds the backend in the installer's records and declares it as `media.backend`: the site's include sends `/dedalo/media/` to it, the agent writes its rules into `/etc/apache2/dedalo/<i>/publication/` (`/etc/httpd/` on the RHEL family), tests that backend's configuration and reloads `dedalo-web@<i>`. No account joins the instance's group. See [Media on Apache, served by the work system's own backend](./install/publication_host_one_machine.md#media-through-the-work-backend).
