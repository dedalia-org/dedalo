---
title: When a code or ontology server cannot be reached because it uses Dédalo's local certificate authority, the panel now says so.
type: fixed
audience: admin
date: 2026-12-25
---
The installer's local certificate authority works in browsers, but another Dédalo server cannot check its certificates, even when it trusts the authority. The update panels said only `unreachable (transport)`. They now name the cause and what the other server needs: a certificate from Let's Encrypt or from its institution. The manual says it where the certificate is chosen, and in [Troubleshooting](./install/troubleshooting.md#local-ca-server-to-server).
