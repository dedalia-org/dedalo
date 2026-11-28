---
title: Publication host: an answer of "by hand" to the settings file or to a refused apply no longer lets the rest of the install run.
type: fixed
audience: admin
date: 2026-11-28
---
Two questions of `provision init`, the guided install of a publication host, could be answered
"by hand" while the install went on as if they were settled:

- **The draft differs from the settings file on the server.** Answering "keep the file on this
  server" left the file alone, but the rest of the run (the service files, the API
  configuration, the vhost lines, the restart, the pairing) had been planned from the draft. The
  server ended with a mix of both. Now that answer stops everything that depends on the file, and
  says how to go on with the server's own settings: run init again without `--draft`.
- **`provision apply` refused because a file it manages was edited by hand, or because a file it
  did not write is in its way.** init took the "by hand" answer itself and continued with the
  restart. Now it stops before it changes anything, and lists the file under *needs your action*
  with the command to run init again. The two cases have their own titles and instructions.

Also, for a host that serves the v1 API: when the FPM service refuses its own configuration
because a pool's directory is missing, the `install -d` command init shows is quoted, so a path
with a space or a shell character is safe to paste; the service's error lines are shown without
control characters; and a failing FPM install that is not the one the site uses no longer stops
the install.
