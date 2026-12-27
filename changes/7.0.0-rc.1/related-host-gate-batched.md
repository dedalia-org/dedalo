---
title: A related search over many host records no longer makes one database round trip per host.
type: security
audience: admin
date: 2026-12-13
breaking: false
---
The related search ("which records point at these") checks every host record the request names against the caller's projects. It used to check them one at a time, so a single request naming a couple of thousand hosts made a couple of thousand database queries. The hosts are now de-duplicated and checked in batches, a few queries per request. What a user may see is unchanged: a host outside their projects still refuses the whole request.
