---
title: A Docker image built from a checkout with closed access rights now starts.
type: fixed
audience: admin
date: 2026-12-25
---
Such a checkout holds files only their owner can read, and the image kept those access rights: the installation stopped at `stack_engine` with `EACCES`, because the engine runs in the container as another user. The image is now readable by that user whatever the rights of the checkout. Images built from an ordinary checkout do not grow. The three backup scripts in `deploy/` still have to be open to others, because their service runs them from the checkout: the installer names the `chmod` command.
