---
title: A lock request with an invalid `component_tipo` is refused.
type: changed
audience: developer
date: 2026-12-23
wc: WC-2026-10-23-lock-section-tipo-grammar
---
`update_lock_components_state` and `get_lock_status` now answer `request.invalid_tipo` when `component_tipo` is present and is not a tipo, as they already did for `section_tipo`.
