---
title: Revoking a permission or tool can no longer be undone by a request already in flight
type: security
audience: admin
date: 2026-11-30
---
The server keeps short-lived copies of each user's profile permissions, project access and granted
tools. A request that read those settings just before an administrator removed a permission could
store the old value again just after the removal, and some of these copies never expired, so the
removed permission kept working until another change or a restart. A copy is now kept only if no
permission, user, profile or tool change happened while it was being read, and every copy expires
after `PERMISSIONS_CACHE_TTL_SECONDS`.
