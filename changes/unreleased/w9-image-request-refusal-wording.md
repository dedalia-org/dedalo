---
title: A refused image update request is now explained in the reader's language.
type: fixed
audience: admin
date: 2026-11-30
breaking: false
wc: WC-2026-11-30-image-request-refusal-details
---
When an image update request (on an installation that runs from a container image) was refused, the Update code panel always showed the server's English sentence, because the reason never reached the browser. The panel now gets the reason and shows its own translated explanation, such as "run Update data first" or "the host updater is not running". See [Updates](./administration/updates/index.md).
