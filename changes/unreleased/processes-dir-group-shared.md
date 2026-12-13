---
title: Several Dédalo instances running as different users can now share one media processes directory.
type: fixed
audience: admin
date: 2026-12-11
---
The media processes directory and its lock directories are now created group-writable with the setgid bit (mode `2770`), whatever the umask. Before, they were created `0750`, so a second instance running as another user of the shared group could not take any audiovisual lock. A directory you created yourself keeps its mode: give it the shared group and `chmod 2770`.
