---
title: Publication host: one instance can no longer stop the shared nginx media map of the others, and the map renders on hosts whose sites log under a home directory.
type: fixed
audience: admin
date: 2026-12-11
---
On an nginx publication host that serves several Dédalo instances, the media map they share is
rendered by one root service. A contribution that service could not read as a known version
used to refuse the whole render, so one instance froze every other instance's map. Now only that
instance is refused and keeps its previous entry; the others still render. A file planted in the
shared folder under another instance's name no longer speaks for that instance, the list of
refusals stays small whatever is planted there, and a special file swapped in (a FIFO) can no
longer hang the service while it holds the host's web-server lock. The service also stops after
ten minutes at most. On a host where a site writes its nginx logs under a home directory
(Virtualmin, ISPConfig) or under `/usr/local`, every map push failed with *nginx configtest
refused the host map* although `nginx -t` passed in a shell; the service now tests nginx's
configuration with the same file access as that shell. Run `provision apply` on the host to
install the new service.
