---
title: Publication host: the documented API v1 calls answer again on Apache and nginx
type: fixed
audience: admin
date: 2026-11-30
---
A guided publication host answered `404` for every documented API v1 data call
(`…/server_api/v1/json/tables_info?code=…`): the routing rule lived in the v1 release's own
`json/.htaccess`, and the web server include sets `AllowOverride None` (nginx reads no
`.htaccess` at all). The include now carries the v1 routing rule itself, for Apache and nginx,
and also refuses v1's `config_api/` folder, which was reachable for the same reason. Run init
again (or `provision apply`) to render the new include; init's last screen now also fetches
`…/v1/json/tables_info`, without the access code, so a host whose calls are not routed is
reported ([guided install](./install/publication_host_init.md#the-last-screen)).
