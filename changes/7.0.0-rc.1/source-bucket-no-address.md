---
title: A misconfigured proxy setting can no longer lock every account out at once.
type: security
audience: admin
date: 2026-12-13
breaking: true
---
When the server could not tell a client's address, it counted every such client against one shared login limit. That happens when `TRUSTED_PROXY_TRANSPORT=none` is set on the unix socket, or when `TRUSTED_PROXY_HOPS` is higher than the number of proxies in front. A hundred wrong passwords from anyone then locked every account, administrator included, and password recovery with them. Such clients are now limited per account only.

`TRUSTED_PROXY_TRANSPORT` must now be `socket`, `tcp` or `none`. Any other value stops the server at start-up and names the setting, where a misspelt value used to be accepted silently.
