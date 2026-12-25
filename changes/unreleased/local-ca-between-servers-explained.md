---
title: Other Dédalo servers can now read a site with Dédalo's local certificate authority, when it has names only.
type: fixed
audience: admin
date: 2026-12-25
---
Every certificate of the installer's local authority also named `127.0.0.1`, and a Dédalo server refuses a certificate of that authority that names an IP address, even when it trusts the authority. So no other installation could take code or an ontology from such a site, and an ontology server could not update from its own files. A new certificate names `127.0.0.1` only when it is asked for (`--host 127.0.0.1`); an existing one loses it at its next renewal, and the staff computers trust nothing again. A site with an IP address among its addresses is still refused: the update panels now say why. See [Troubleshooting](./install/troubleshooting.md#local-ca-server-to-server).
