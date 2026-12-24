---
title: Site builder: the pairing script now runs as the engine account and refuses root.
type: security
audience: admin
date: 2026-12-24
breaking: false
---
The manual and the script told the operator to run `scripts/site_builder_pair.ts` with `sudo`, inside a checkout that the engine service account can rewrite. The script now runs as that account and refuses root, which only reads the credential and pipes it in with `--token-stdin`. The fragment that `provision apply` renders prints this one command, with the paths filled in ([the command](./administration/site_builder.md#5-pair-the-engine)).
