---
title: Model downloads and the installer's Bun download check every redirect before following it.
type: security
audience: admin
date: 2026-12-12
---
Downloading an AI model, and the installer's download of the pinned Bun runtime, followed the server's redirect (the model hub to its CDN, GitHub to its asset host) without checking where it led: a redirect to an address inside the institution's network, or to plain http, was followed. Every hop is now checked like any other outbound request — https only, and every address the name resolves to must be public — before it is connected to, and the connection goes to the address that was checked. A refused hop fails that file with "download refused by the outbound guard"; the operator log names the address. A host that cannot resolve the name at all (offline, air-gapped) still reports an ordinary "download failed". These two downloads now connect directly: an HTTP proxy set in the environment is not used for them.
