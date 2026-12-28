---
title: "Site builder: a service stopped in the middle of its work leaves nothing in the way."
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
A publish cut half way left a hidden copy that counted against the site's disk quota for ever. An agent's commit cut half way left a lock, and from then on none of the site's work was recorded in its history. The first is now removed when the service starts, the second before the next commit.
