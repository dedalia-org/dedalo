---
title: The site builder's provisioner no longer fails when its starting directory is removed
type: fixed
audience: admin
date: 2026-12-01
---
When the directory the site builder's provisioner was started from was removed while it ran (an
installer's own stage, cleaned up before the end), every directory it created, file it wrote and
file it renamed failed with "no such file or directory". It now carries on and ends in `/`.
