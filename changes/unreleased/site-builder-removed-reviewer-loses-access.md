---
title: A reviewer removed from a site’s draft loses access with the next run.
type: security
audience: admin
date: 2026-12-24
breaking: false
---
With the password file of one reviewer missing, `provision apply` left the whole preview password file as it was, so a reviewer who had been removed, or whose password had been replaced, could go on opening the drafts. Now that run writes the file for the others, and only the reviewer whose file is missing has to wait. See [Site Builder](./administration/site_builder.md).
