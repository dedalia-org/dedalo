---
title: Site builder: `provision` refuses a value given to an on/off flag
type: fixed
audience: admin
date: 2026-12-11
---
Before, `provision` read a flag that takes no value as "on" even when a value followed it.
So `provision remove --purge-published=false` purged the published site. Now such a flag
(`--purge-published`, `--all`, `--engine`, `--help`) written as `--flag=value` is refused
with exit code 2, and nothing is read or written. See the exit codes in
[the site builder guide](./administration/site_builder.md).
