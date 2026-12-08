---
title: Activity entries written by background work show the IP as unknown instead of leaving it blank.
type: fixed
audience: admin
date: 2026-11-28
wc: WC-2026-11-28-activity-host-unknown
---
Entries in Activity recorded by work that has no browser behind it — scheduled maintenance, the
image and text indexing for AI search, media processing jobs and exports — had an empty IP
column. They now show `unknown`, the same value already used for command-line scripts and the AI
assistant's command-line connection, so every entry says where it came from.
