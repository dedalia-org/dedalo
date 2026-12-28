---
title: The API, security and data-model pages now describe what the engine actually does.
type: fixed
audience: developer
date: 2026-12-17
---
Several reference pages described behaviour the engine no longer has:

- A new record created from a portal is reported as `data.created_section_id`, not `result->created_section_id` ([RQO](./api/rqo.md)).
- The lock answer's maintenance banner is `{msg, class_name}` or `false`, and the client adopts it only from a successful answer ([events](./core/events.md#dedalo_notification)).
- A Time Machine read is never permission-exempt: a past value needs the section's Time Machine grant and read access to that component. A `count` counts the query it is sent. A portal `limit: 0` returns up to the client ceiling (`DEDALO_SEARCH_CLIENT_MAX_LIMIT`), not every row ([request config examples](./core/request_config_examples.md)).
- On the [security page](./core/system/security.md), a refused check throws `perm.denied`, a global admin's record access goes through the same per-record check as everyone's, and a non-admin may read Time Machine columns of a section they hold the grant for.
- An e-mail address is checked on the client only, and password values are masked on every read and refused by diffusion ([string data](./core/data_model/string.md)).
