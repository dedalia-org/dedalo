---
title: The publication host panel now knows whether the web server reaches shared media
type: fixed
audience: admin
date: 2026-12-01
wc: WC-2026-12-01-publication-host-web-access-computed
---
*Media reachable by the web server* stayed *unknown*, and **Probe media** said the media was not
traversable, on hosts where the web server reached the media through an access list (the
`setfacl` lines the guided install prints) or through a group. The agent looked only at the
permission bits for "others". It now works the answer out the way the system does: each
directory's owner, group, permission bits and access list from `/` down to the publication
markers, and the groups the web server's account belongs to. The row is OK when the web server
passes, red when a directory is closed to it (Probe media's line starts with the `setfacl`
command that opens the directory, so it is never cut off, with the path quoted so it can be pasted as it is), and unknown when one of those facts cannot be read or the media is on a network mount (NFS, SMB, sshfs), where the file server decides — Probe public gate then proves it. The agent needs
`getfacl` (package `acl`) for access lists; without it, the permission bits are judged and the
line says to install the package first. Update the publication host's agent with the work system: an older agent's status is
not read.
