---
title: The API reference lists every callable action, with its session and CSRF rule.
type: fixed
audience: developer
date: 2026-12-20
---
The action index of the [JSON API reference](./api/dedalo_api_v1.md#api-classes-and-actions-from-the-action-registry) had fallen behind the server: some callable actions were missing, the text-area tag actions (`dd_component_text_area_api`) were said not to exist, and object identification and external-record search had no entry. The index is now generated from the server's own action registry, so it lists every callable action and nothing else, each with whether it needs a session and when its CSRF token is checked.

The CSRF section of the [RQO reference](./api/rqo.md#security-model-summary) said every action callable without a login is also exempt from the CSRF check. It is not: such an action runs without a token only for a caller with no session, and `change_lang`, for one, checks the token of a logged-in caller. The section now says so. The README's link to the settings reference is fixed too. The [API module page](./core/system/api.md) no longer keeps its own action list for each class: it names each class's concern and links to the generated index, and it now describes the two `dd_core_api` actions it had left out (`get_activity_metric`, `get_ip_country`).
