---
title: An outside AI model no longer receives restricted text through a computed field, an inverse reference or a list label.
type: security
audience: admin
date: 2026-12-24
breaking: false
wc: WC-2026-12-23-ai-egress-hop-targets
---
The assistant refused an answer that named a restricted section, but some values do not name the record they come from: the terms shown by an information widget, the records listed as pointing at this one, the label of a select. They could reach an outside model. The check now covers the section each of them is read from. Asking whether an index or a list of children is empty is checked in the same way, because it is a question about the records that point here. When a value does not say its source, every section its field can read is checked, so a read may be refused for a section the field only could show. Assistants running on a local model are not affected. See [privacy and security](./administration/ai/assistant/privacy_and_security.md#the-egress-gate).
