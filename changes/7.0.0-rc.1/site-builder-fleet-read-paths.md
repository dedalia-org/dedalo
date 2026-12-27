---
title: Site builder: one museum's service files can no longer lie inside another museum's folders.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
On a host with several instances, `provision check` accepted a declaration whose Dédalo checkout,
Bun, reviewer password file, polkit rules directory or tmpfiles directory was inside another
instance's workspaces or webspaces, where that instance's agent can write. It is now refused, and
the message names both instances and the path.
