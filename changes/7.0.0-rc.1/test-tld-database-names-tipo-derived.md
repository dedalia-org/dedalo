---
title: The test suite's diffusion target databases no longer carry an installation's name, and the browser suite's server reaches only the suite's own MariaDB.
type: fixed
audience: developer
date: 2026-12-12
wc: WC-2026-12-12-test-tld-database-names-tipo-derived
---
Two diffusion `database` nodes of the suite-owned `test` ontology were named after real installations' publication databases. The server that the browser client suite starts also read its MariaDB settings from the installation's private `.env`, so opening the diffusion tool in that suite looked up such a database on the developer's own MariaDB server. Every test diffusion database is now named after its node (`<tipo>_…`), which no installation's database can equal. The suite's servers (`bun run test:client`, `test:client:server`, `test:crawl`, `test:tools:phone`, `test:update`) start and use the suite's own per-lane MariaDB, and refuse to start if it cannot run. Rebuild the suite database with `bun run test:db:setup`.
