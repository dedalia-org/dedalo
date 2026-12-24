---
title: The configuration migration from v6 points the update servers at the v7 ones.
type: fixed
audience: admin
date: 2026-12-24
---
A v6 configuration names `master.dedalo.dev` in `CODE_SERVERS` and `ONTOLOGY_SERVERS`, and the migration copied it unchanged. That server updates v6 installations only, so the migrated v7 installation could get no code, security or ontology update, and nothing said why.

The migration now writes the official v7 server (`master7.dedalo.dev`) in those entries and carries your own mirrors unchanged. **If you migrated with an earlier beta**, check both keys in `../private/.env`: while an entry names the v6 server, the log has one line at startup with the address to write ([Hand-set keys](./install/migrating_from_v6.md#52-hand-set-keys)).
