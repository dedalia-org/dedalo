---
title: The Docker stacks no longer fill the disk with web server logs.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
The full stack's nginx wrote its logs inside the container, where nothing rotated them, and several services had no log limit. Every service now keeps at most three files of 10 MB, and `docker compose logs nginx` shows the site's requests. The limit applies to a container when it is created again: an update of the image does that for the engine, and `up -d` for the others.
