---
title: An AI assistant's change plan may point at a record it creates only as that record's id.
type: changed
audience: developer
date: 2026-12-11
wc: WC-2026-10-01-change-plan-write-door
---
A change plan proposed by the assistant can create a record and then refer to it before it exists, with `{ref: "<step id>"}`. The reference was accepted anywhere in the plan, so it could stand for a record of another section, or for a value that is not a record id. It is now accepted only as the `section_id` of a target whose `section_tipo` is the section the referenced step creates. Any other use refuses the whole plan before anything is written. The rule now also covers a reference inside a list.
