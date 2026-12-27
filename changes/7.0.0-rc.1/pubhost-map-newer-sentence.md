---
title: Publication hosts: the "newer media map" message now says only that instance is held back.
type: fixed
audience: admin
date: 2026-12-11
---
The publication host's map renderer can be older than the map an instance sends it. The
Publication hosts panel used to report that "the shared map was left as it is" and to blame
another instance. Since the host now holds back only the instance with the newer map, the message
now says that this instance's entry keeps its previous state, that the other instances on the
host are served as before, and that running `provision apply` on the host for the instance with
the newer Dédalo upgrades the renderer.
