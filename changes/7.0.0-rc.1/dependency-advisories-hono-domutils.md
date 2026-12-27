---
title: Two libraries are updated to close published advisories.
type: security
audience: developer
date: 2026-12-23
---
`hono` is now 4.13.28 in the work system and in the Publication API v2, and every copy of
`domutils` is 4.1.2. The `domutils` advisories describe HTML and XML documents built to use
too much processor time or memory when they are read. The `hono` advisory concerns its AWS
Lambda adapters, which Dédalo does not use.
