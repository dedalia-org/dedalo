---
title: Registering tools twice at the same time no longer creates duplicate tool records.
type: fixed
audience: admin
date: 2026-11-30
breaking: false
---
Two *Register tools* imports running at once (two administrators, two tabs, a double click) could each create a registry record for the same new tool; switching the tool off then reached only one of them, so the tool stayed offered. Each tool's registry write now takes a lock and re-reads the tool by name before choosing to insert or update, and a pre-existing duplicate is always addressed at its lowest record id.
