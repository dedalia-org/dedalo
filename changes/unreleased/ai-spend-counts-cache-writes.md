---
title: The AI spending limit now counts every token the provider bills, including prompt-cache writes.
type: fixed
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-ai-usage-billed-total
---
The daily AI budget charged the assistant only for some of the token counts the provider reports. Anthropic reports the tokens written to its prompt cache separately, so a turn was charged for almost none of its input and the limit could be passed many times over. Every assistant turn and every grounded answer is now charged the whole billed usage the provider reports. The assistant's usage summary also shows the cache-write tokens and a total. See [the assistant configuration](./administration/ai/assistant/configuration.md).
