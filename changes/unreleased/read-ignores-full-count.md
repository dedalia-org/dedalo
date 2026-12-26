---
title: A read request that also asks for the total answers its records.
type: fixed
audience: developer
date: 2026-12-24
breaking: false
wc: WC-2026-12-24-read-ignores-full-count
---
A `read` sent with `full_count: true` answered a single entry without a record in it. It now answers the records; ask for the total with the `count` action.
