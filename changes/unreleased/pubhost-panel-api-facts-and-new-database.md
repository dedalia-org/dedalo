---
title: The publication panel shows its API facts as labelled rows and proposes a new database name
type: fixed
audience: admin
date: 2026-12-01
---
In Maintenance › Publication › Publication server API, this work system's publication settings
(diffusion domain, publication languages, resolve levels, API v1 databases, published sections)
now appear as labelled rows, like the other maintenance panels. Before, they ran together as
small unstyled lines.

When a Dédalo publishes to no MariaDB database yet, **Propose** in Publication hosts now fills in
a new database name, the same `web_<entity>` the guided install proposes, and says that it is a
new database. Before, the field stayed empty and the guided install asked for the name.
