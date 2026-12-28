---
title: A wrong value in DEDALO_ADDITIONAL_TOOLS is now reported.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
A value that was not valid JSON, or an entry without a `path` or with the address of another site, was ignored without a word: the tools were simply not there. The server log now names the key, the entry and the reason. See [Configuration](./administration/configuration/config.md).
