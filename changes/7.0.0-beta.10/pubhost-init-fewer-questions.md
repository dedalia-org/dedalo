---
title: Publication host init asks fewer questions, and a second run of a converged host asks none
type: changed
audience: admin
date: 2026-11-30
---
On a one-machine install with API v1 and v2 whose work system published to no database yet,
init asked eleven questions; it now asks seven. What the host itself shows is said as a fact
and no longer asked: how v1 reaches MariaDB when a socket file is found on the server, the
database v1 reads when only one is named, and that v1 uses the same read-only account as v2.
The account's name has a proposed value (`<entity>_ro`, Enter takes it). Logs the web server
package's own rotation already covers (`/var/log/apache2/<domain>_error.log` and the like)
are no longer offered to be moved: init reads that rotation file instead of assuming.

Running init again on a host that is already right now ends with *everything is already
right: nothing is left to do* and asks nothing. An optional decision you answered *leave it
as it is* is remembered until what it was about changes, and the templates init keeps for
re-runs are no longer written again behind an *Apply these 1 changes?*.

The site's home no longer has to be typed in the panel when it is not `/home/<domain>`: with
the field left empty, a first install takes the directory that holds the `DocumentRoot` of the
site's own virtual host, when that directory is clearly the site's own (inside `/home`, `/srv`
or `/var/www`, and shared with no other site). A site that is already installed keeps its
home on every later run.

For a MariaDB on another machine on a server that also runs one, run init with
`--decide api_config.v1_db_transport=tcp`
([the questions](./install/publication_host_one_machine.md#3-answer-the-questions)).
