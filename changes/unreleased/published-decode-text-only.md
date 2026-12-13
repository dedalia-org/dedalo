---
title: Published texts no longer decode character references inside HTML attributes.
type: security
audience: user
date: 2026-12-13
wc: WC-2026-12-13-tag-marks-data-state-only
---
When a text is published, encoded characters such as `&#233;` are turned back into characters. That step also ran inside HTML attributes, where an encoded tab or space could split one attribute value into a new attribute on the public page. It now runs only on the visible text; attributes are published as stored, and browsers show them the same way.
