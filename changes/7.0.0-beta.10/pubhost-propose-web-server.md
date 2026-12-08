---
title: A new publication host on this server is proposed with the web server Dédalo already runs behind
type: fixed
audience: admin
date: 2026-11-30
---
In Maintenance, Publication hosts, **Propose** left *Web server* on Apache even when the work
system on the same server runs behind nginx, so a draft saved as proposed named the wrong
server. For a website on this server, Propose now reads which web server Dédalo's installer set
this work system up behind and proposes that one. Apache remains the proposal when the server
does not tell, and for a website on another server
([New publication host](./install/publication_host_operations.md#new-publication-host)).
