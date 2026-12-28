---
title: Replacing a media file twice within a minute no longer loses the first backup, and restores pick the right deleted version.
type: fixed
audience: admin
date: 2026-12-11
---
A file moved to a `deleted/` folder is stamped to the minute. A second replacement of the same file within that minute used to overwrite the first backup, so the original was lost. The second move now takes the name `<stamp>-1` (then `-2`, and so on) and never replaces an existing backup. Deleted versions are now ordered by the time their name records. Before this, the seconds-precision names of earlier installs sorted above the minute-precision names of the same day, so a restore could bring back the wrong version.
