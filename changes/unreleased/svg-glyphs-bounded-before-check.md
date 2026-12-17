---
title: List views of transcriptions with very many image marks no longer check access to every mark.
type: fixed
audience: user
date: 2026-12-17
breaking: false
---
A transcription shows at most 64 different image marks; the rest appear empty. The access check that decides whether you may see each mark's image ran for every mark before that limit was applied, so a text with a few hundred marks cost a few hundred checks in every row of a list. Only the first 64 different marks of a text are now checked and shown. A text now shows the same marks whatever was displayed before it.
