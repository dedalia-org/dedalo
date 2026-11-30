---
title: Publication host: "unreachable" after the install now says that Dédalo must be started from a new login
type: fixed
audience: admin
date: 2026-11-30
wc: WC-2026-11-30-publication-host-reachable-cause
---
init adds the account that runs Dédalo to the group of the agent's socket. When no service
runs Dédalo, it told you to *stop it and start it again the way you start it*, which is not
enough: a shell or a `tmux` session opened earlier keeps its old groups, and so does a Dédalo
started from it. The panel then showed the host as *unreachable* with no reason. init now says
to start Dédalo from a new login (or through `sg <group> -c`), and the panel's **Reachable**
row reads the groups of the running Dédalo itself: when it lacks the socket's group, the row
says so and how to fix it
([the panel says why](./install/publication_host_troubleshooting.md#panel-reachable-group)).
init's report also names the account in the by-hand `usermod` line instead of
`<that account>`.
