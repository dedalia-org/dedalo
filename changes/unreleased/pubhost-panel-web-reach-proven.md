---
title: The publication host panel says who can tell whether the web server reaches the media, and turns OK once it is proved
type: fixed
audience: admin
date: 2026-11-30
wc: WC-2026-10-03-publication-hosts-widget
---
On one machine, after giving the web server's account access to the media directory with the
`setfacl` lines the guided install prints, the panel's **Media reachable by the web server**
row stayed *UNKNOWN unverified_owner_group* while the guided install said the directory was
reachable. The publication agent is an unprivileged account and can only read permission bits,
which do not show an access list. The row now says so under it, and says what can tell: the
guided install (it asks the system as the web server's account on every run) and the web
server itself. Once **Probe public gate** has fetched a published file through the public URL,
the row reads *OK proven_by_public_gate*.
