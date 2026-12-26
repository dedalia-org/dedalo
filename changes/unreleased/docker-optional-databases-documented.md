---
title: Docker: how to start the MariaDB and pgvector services is documented, and a missing password is named.
type: fixed
audience: admin
date: 2026-12-24
---
The `diffusion` and `rag` profiles needed passwords that no page named, and the pgvector service created a database with another name than the one Dédalo opens. The [Docker page](./install/docker.md#the-stack) now lists the lines for `.dedalo.env` and `/private/.env`, the database is `dedalo7_rag`, and a service without its password stops with the name of the key. An existing database is not renamed. The by-hand recipe at the top of `docker-compose.yml`, which could not work, is gone: use the installer. The [semantic search guide](./administration/ai/rag_cookbook.md) now creates its database as UTF8, like the main one.
