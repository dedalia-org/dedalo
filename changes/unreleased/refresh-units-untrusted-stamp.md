---
title: The root installer no longer hangs on a planted build stamp in an instance's tree.
type: security
audience: admin
date: 2026-11-30
---
`--refresh-units` and the sibling-instance check read the build stamp of the instance's code tree. The service user can write that file. A pipe, a link to a device or a very large file there made the root installer hang or run out of memory, so it could not apply a security refresh. Root now reads the file only if it is a small regular file. Anything else is reported as "no build stamp". A stamp whose version text holds control or other non-printable bytes is also reported as "no build stamp", so nothing the service user writes there reaches root's terminal.
