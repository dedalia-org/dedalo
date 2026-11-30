---
title: The server no longer builds the media folders at start when the media volume looks unmounted; it reports it instead.
type: changed
audience: admin
date: 2026-11-30
wc: WC-2026-11-30-media-tree-boot-never-from-nothing
---
At every start the server checks the media folder tree and adds any folder that is
missing. It now does that only for a tree that is already installed, one that holds at
least one media type folder (`image`, `av`, `pdf`, `svg` or `3d`).

If the media root holds none of them, or does not exist, the server creates nothing and
writes an error to its log beginning `[media tree] boot created NOTHING`. That is what an
unmounted media volume looks like: its empty mount point, or the empty folder Docker
creates for a missing volume. Filling it would hide the problem, and a database restore
would then read the empty folders as "no media files" and could give new records the
numbers of existing files.

What to do: mount the media volume and restart the server. On a new installation, run the
installer, which creates the folder tree. The message says whether the root sits on the
same disk as its parent folder, which helps tell a missing mount from a single-disk
installation.
