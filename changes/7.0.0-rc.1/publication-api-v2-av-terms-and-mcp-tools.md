---
title: Audiovisual fragments list their thesaurus terms in the language of the transcription, and the agent tools accept exactly what the REST endpoints accept.
type: fixed
audience: developer
date: 2026-12-11
---
On a publication in several languages, the terms of an audiovisual indexation fragment counted each language's row against the limit of ten, so as few as three or four terms were listed, labelled in an arbitrary language. Up to ten distinct terms are now listed, labelled in the language of the transcription served. The agent (MCP) tool for indexation fragments accepted a fractional `tag_id` — which could match another tag's passage — and negative timecodes; it now applies the same bounds as the REST endpoint. The agent tool for audiovisual fragments, called without a table, now reads the configured `AV_TABLE` instead of a table named `interview`.
