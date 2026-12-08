---
title: The assistant's daily token limit now holds — each model call is reserved, input included, before it is made.
type: security
audience: admin
date: 2026-11-30
wc: WC-2026-11-30-agent-spend-per-turn
---
An assistant conversation set aside only the answer's tokens before it ran. The conversation
history it resends on every step, and what its tools returned, were counted only afterwards, so one
long conversation could pass a user's daily token limit, and several at once could pass it many
times over. Now every call to the model reserves its whole possible cost first (what is sent plus
the longest answer the model may give) and is corrected to the real use afterwards. When the day's
limit would be passed, the conversation stops there with the usual "AI budget exhausted" message.
A very long conversation therefore needs more of the day's room to start a step than it finally
uses.
