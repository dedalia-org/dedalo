---
title: The assistant no longer sends the screen summary or a local model's earlier answers to an external model.
type: security
audience: admin
date: 2026-11-30
wc: WC-2026-11-30-agent-provider-door
---
On an external (cloud) model, the egress gate judged the assistant's tool calls, but two other
parts of each request went out unjudged: the summary of the record open on screen (its field
values, a protected section's included) and the earlier answers of the conversation, which a local
model may have written from protected records. Every request to a model now passes one judge
before it leaves the server. On an external model the screen summary is dropped (the record's
section and id still go), and an earlier answer goes through only if an external-model turn wrote
it for the same user; otherwise the model sees a note that an answer was withheld. After a server
restart an external conversation sees its own earlier answers as withheld too. See
[Privacy & security](./administration/ai/assistant/privacy_and_security.md#the-provider-door).
