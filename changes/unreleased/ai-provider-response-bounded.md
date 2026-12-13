---
title: A slow or oversized answer from an AI provider can no longer hold a request forever.
type: fixed
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-ai-provider-body-bounds
---
The grounded-answer action's time limit stopped counting as soon as the provider started answering, so a provider that stopped halfway kept the request open for ever, with its AI budget reservation held. No AI provider answer had a size limit either. Every answer from a language model, an embedding service or an image encoder is now read within its time limit and refused past 32 MiB. A grounded answer or an assistant turn that runs out of time now ends with the usual "could not be generated" or "assistant not available" error instead of waiting for ever; the server log says whether the provider stalled or sent too much.
