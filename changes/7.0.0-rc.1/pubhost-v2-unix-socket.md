---
title: "Publication host: API v2 listens on its own unix socket; the v2 port is gone."
type: changed
audience: admin
date: 2026-12-17
breaking: true
wc: WC-2026-12-17-publication-host-v2-unix-socket
---
On a publication host, each instance's Publication API v2 now listens on a unix socket,
`/run/dedalo_publication_v2/<instance>/live/v2.sock`, and the web server proxies to it; no
program on the machine can take its place on a TCP port any more. The release check boots
each new release in one of four scratch slots, each on its own socket, and checks who owns the
socket before trusting its answer. A host declaration or a panel draft that still names
`v2.port` is refused: remove `v2.port`, write `v2.health_url` without a port
(`http://localhost/health`), and run `provision apply`. The panel's *New publication host*
form no longer asks for a port.

Only the web server and the publication agent can connect to the socket. Each instance gets its
own group, `<instance>_v2sock`, holding just those two. `provision apply` creates the group, adds
the web server's account to it (the site's web server, never a separate media server's), and
reloads the web server. This group is the one thing `provision apply` creates that is not a file:
it never creates accounts, and it touches only its own instance's group. On RHEL, Rocky and Alma with SELinux,
the socket's directory gets its own type, and the publication host's policy module lets the web
server connect to v2 through it and nothing else.
