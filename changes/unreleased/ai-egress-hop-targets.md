---
title: An outside AI model can no longer test values in a restricted section through a link field that also points to a public one.
type: security
audience: admin
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-ai-egress-hop-targets
---
The assistant checked the sections a search named. A search through a link field looks in every section that field can link to, so naming the public one also tested the restricted one, and the model could learn whether a protected record matched. The check now covers every section each step of the search can reach, in filters and in sort keys, and refuses the search if one is restricted. Assistants running on a local model are not affected. See [privacy and security](./administration/ai/assistant/privacy_and_security.md#the-egress-gate).
