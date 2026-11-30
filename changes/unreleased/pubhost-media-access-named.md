---
title: Publication host: init says when the agent cannot reach the media directory, with the lines that grant it
type: fixed
audience: admin
date: 2026-11-30
---
On one machine the work system's media directory often sits under a directory that keeps
other accounts out (a home of mode `0750`). The publication agent then could not even see the
media directory: the panel showed **Media mount** as *BLOCKED* with `absent`, and neither init
nor the docs said why. init now checks, as the agent's own account, every directory down to
the media directory and its publication markers. When one stops the agent it is listed under
*needs your action* with its owner and mode and the exact `setfacl` lines that grant what is
missing, and nothing of yours is changed. Once granted, the next run sees it and lists the item
as right. The panel's row now says where the fix is
([`account.media_access`](./install/publication_host_troubleshooting.md#init-account-media-access)).

Directory names with a space, a quote or a `$` are printed quoted, so the lines can be pasted
as they are. Where the name of a directory keeps init from asking the system as the agent's
account (a space, an accented letter), init says which directory it could not judge instead
of stopping.
