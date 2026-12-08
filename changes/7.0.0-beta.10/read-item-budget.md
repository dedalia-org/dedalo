---
title: "A single read that would return more than 200 000 items is refused."
type: security
audience: developer
date: 2026-12-06
breaking: false
wc: WC-2026-12-06-emission-budget
---
A read whose columns and related records would add up to more than 200 000 data items in one
response now fails with `request.read_too_large` (HTTP 400) instead of building the whole
answer in memory. Before, one request with a crafted column map could exhaust the server's
memory. Ask for fewer rows or columns. The application's own lists stay far below the limit.
