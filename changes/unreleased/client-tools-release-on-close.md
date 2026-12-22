---
title: Closing a tool now stops what it started, and a closed tool no longer slows the page.
type: fixed
audience: user
date: 2026-12-20
---
Some tools and editors left work running after you closed them or after they redrew. Over a long session this made the page slower and kept memory in use. Now each one stops what it started:

- **Transcription.** Closing the tool while a browser transcription is running stops it and deletes the temporary audio copy. The "leave page?" warning no longer stays behind. The check on a model download stops when the panel redraws.
- **Translation.** The browser translation model is shared by Translation and Multi-language translation. It is now freed when the last of the two closes, not while the other is still using it. Closing one tool mid-run stops only its own run.
- **Assistant.** The chat panel no longer adds a page-wide click handler each time it redraws.
- **Tool keyboard shortcuts** end with the button that offers them, so paging through a list keeps them working. Other keys keep their normal browser behaviour.
- **Text editor and inspector.** Their size and position watchers end with them.

See [client lifecycle](./core/client/lifecycle.md).
