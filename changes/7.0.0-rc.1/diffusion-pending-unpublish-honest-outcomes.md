---
title: Pending unpublish work no longer retries forever, and a file removed without being made durable says so.
type: fixed
audience: admin
date: 2026-12-20
breaking: false
---
A pending-unpublish record that carries no publication address could never be completed, but it was retried on every pass and never marked: it now records why it is stuck, so it stops counting as fresh work. And when a published file was removed but the folder could not be flushed to disk afterwards, the outcome said "unlink failed"; it now says that the removal happened but was not made durable, and the retry makes it durable before it reports the record unpublished.
