---
title: A request body that is too large gets a readable answer from the Publication API.
type: fixed
audience: developer
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-publication-api-v2-request-body-413
---
A batch larger than `MAX_BODY_SIZE` was refused with an empty `413` that a web page saw as a network error. It is now a `request-too-large` problem document that any page can read. See [HTTP semantics](./diffusion/publication_api/v2/http_semantics.md#status-code-table).
