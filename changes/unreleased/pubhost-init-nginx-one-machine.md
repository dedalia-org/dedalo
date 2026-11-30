---
title: Publication host init works on a server whose Dédalo work system runs on nginx
type: fixed
audience: admin
date: 2026-11-30
---
On one machine with nginx serving both the work system and the publication site, the guided
install of a publication host stopped before its first question (`parse(nginx) … unexpected '}'`),
and after First use every later run stopped the same way: init could not read the `${name}` form
of an nginx variable, which Dédalo's own media rules use. It now reads nginx's configuration by
nginx's own rules. It also no longer calls the work system's media map "hand-placed" nor offers to
move it: that file belongs to the work system's installer, which includes it by name, so removing
it made nginx refuse its configuration and init undid the change, never reaching the site and the
pairing. init leaves that map as it is and says how it stands beside the one it manages
([one media map for the host](./install/publication_host_init.md#nginx-one-media-map-for-the-host)).
