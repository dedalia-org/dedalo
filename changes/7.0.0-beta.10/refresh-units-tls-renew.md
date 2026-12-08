---
title: The `--refresh-units` command now also re-renders the local certificate authority's renewal drop-in.
type: fixed
audience: admin
date: 2026-11-30
---
On an instance with a local certificate authority, `--refresh-units` copied the new certificate generator but left the nightly renewal running it with the arguments of the release that installed it. A release that changed those arguments made every renewal fail, and the certificate expired without warning. The command now rewrites the renewal's drop-in (`dedalo-tls-renew@<i>`) from the install's plan, like the other drop-ins.
