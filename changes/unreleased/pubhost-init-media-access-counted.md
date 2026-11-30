---
title: The guided install of a publication host counts the access you granted the agent on the media directory
type: fixed
audience: admin
date: 2026-11-30
---
After the `setfacl` lines the guided install prints for the agent's account on a shared media
directory, every later run still listed them under *needs your action* and never said that
everything was already right, although the agent could read the directory. The check ran
from the install's own working directory, which the agent's account may not enter, and the
program it used reported that as a failure. It now runs from `/`, and the system's answer
decides at every directory, access lists included
([`account.media_access`](./install/publication_host_troubleshooting.md#init-account-media-access)).

A run that created the agent's account and then stopped at a later change also prints those
lines now, instead of saying the account did not exist yet.
