---
title: A publication host with a long instance name installs.
type: fixed
audience: admin
date: 2026-12-25
breaking: false
---
An instance name may have 32 characters, but from 22 on the name of the timer that rotates the audit trail was refused
as too long, and `provision` stopped before it changed the services. Every name the declaration accepts now works.
