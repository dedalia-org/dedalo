---
title: An interrupted `provision apply` no longer forgets to restart the publication services.
type: security
audience: admin
date: 2026-12-22
---
If `provision apply` stopped after writing new settings or certificates, the next run found the files right and did not restart the agent, which went on with the old ones: a certificate authority replaced to revoke a leaked bundle stayed trusted. The pending restart is now recorded on the server, `provision check` reports it, and the next `apply` does it.
