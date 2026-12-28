---
title: The installer no longer generates DEDALO_SALT_STRING, which nothing in v7 reads.
type: changed
audience: admin
date: 2026-12-11
---
The installer used to generate `DEDALO_SALT_STRING`, show it once, and ask you to keep it with your backups because "the stored passwords cannot be verified without it". That was wrong: v7 stores each password as an Argon2id hash that carries its own salt, and the v6 key only ever seeded a session token. Nothing in v7 reads it.

A new install no longer writes the key, and the installer no longer requires it to be in `.env`. A line already in your `.env` is kept as it is and ignored; you may delete it. The installer also stops writing `DEDALO_DIFFUSION_DB_NAME`, which nothing reads either: each publication names its own target database. Every key the installer writes is now a documented configuration key. For scripts: `install.sh --status --json` no longer reports `salt_generated`.
