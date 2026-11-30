---
title: After a failed step, the guided publication-host install no longer lists undo commands as things still to do.
type: fixed
audience: admin
date: 2026-11-30
---
When a step of `provision init` failed after earlier steps had changed the server (the site's
home given to root, an SELinux boolean set), the commands that would take those changes back
were printed under *still to do*. They read as steps: running them undid decisions just taken.
They are now printed apart, under *to undo what this run changed — ONLY if you abandon the
install*. A re-run keeps those changes and goes on from them.
