---
title: A publication API setting left empty in its environment file takes its documented default.
type: fixed
audience: admin
date: 2026-12-11
---
The deployment guide says an empty variable takes its default, but an empty number was read as `0`: `REQUEST_TIMEOUT_MS=` or `DB_STATEMENT_TIMEOUT_MS=` switched the public API's time limits off, and an empty `RATE_LIMIT_RPM=` its rate limit. Every variable left empty now takes its default; `0` written explicitly still disables a time limit. Two keep their own meaning: an empty `BASE_PATH` serves the API from the root, and an empty `DB_NAMES` stops startup.
