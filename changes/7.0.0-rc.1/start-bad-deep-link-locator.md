---
title: A broken record link now says it is invalid instead of showing a server failure.
type: fixed
audience: user
date: 2026-12-13
breaking: false
wc: WC-2026-12-13-start-locator-invalid-source
---
Opening a record link whose address was cut short or damaged (for example by copying it from an email) showed a generic server failure and wrote an error to the server log. The page now reports that the link is invalid, as it already did for other malformed parts of a link.
