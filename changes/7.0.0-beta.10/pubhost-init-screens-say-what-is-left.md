---
title: A publication host's guided install no longer repeats itself or names answered questions as still open
type: fixed
audience: admin
date: 2026-11-30
---
The guided install of a publication host now asks *Apply this 1 change?* for a single change.
The summary printed before the confirmation lists an answered decision under what the install
will do (or under what only you can do), never again under *you decide*. Nor does it list, under what the install will do, a change that a skipped decision drops or that waits for something you chose to do by hand. When every answer was
kept from an earlier run, the report is no longer printed a second time. A run that stops for
something only you can do (a missing virtual host, MariaDB not installed) names every question
the next run asks, and links its own help entry instead of the one for open decisions
([troubleshooting](./install/publication_host_troubleshooting.md#init-refused-action)).
