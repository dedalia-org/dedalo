---
title: Updating from a prerelease to the release of the same version now also updates tools, search stores and media rules.
type: fixed
audience: admin
date: 2026-12-23
---
An update between two builds of the same version (for example a release candidate to 7.0.0) replaced
the code and applied the database migrations, but skipped the `ancillary` phase: a tool the release
added was not registered, changed tool labels were not applied, and a search store or a media rule
file could stay as the previous build had left it. Every code update now runs that phase, including
one planned by the older version. See
[the ancillary phase](./administration/updates/index.md#the-ancillary-phase).
