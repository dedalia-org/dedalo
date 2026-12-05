---
title: The coin acquisition tool reads auction pages in linear time.
type: security
audience: admin
date: 2026-12-05
wc: WC-2026-12-05-numisdata-acquisition-input-bounds
---
The numismatic acquisition tool used to read some prices and coin descriptions on auction pages
with patterns whose cost grew with the square of the text: one crafted lot could hold the server
for seconds. It now reads every page in time proportional to its length, with the same results.
A pasted page larger than 20 MiB is refused, and a price cell longer than 256 characters is no
longer read as a price.
