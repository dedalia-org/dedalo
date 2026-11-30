---
title: The publication API v1 documentation page no longer contacts validator.swagger.io
type: fixed
audience: admin
date: 2026-11-30
---
The interactive documentation of the publication API v1 (`docu/ui/`) asked
validator.swagger.io for a validity badge, sending it the address of the site's API
description. The page now switches that off, as the API v2 documentation already did, and
loads nothing from another server.
