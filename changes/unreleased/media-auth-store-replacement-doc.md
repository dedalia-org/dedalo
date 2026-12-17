---
title: The media protection guide now explains that replacing or restoring the session store does not revoke media access, and how to revoke it.
type: security
audience: admin
date: 2026-12-17
---
Deleting the session store to log everyone out, or restoring it from an older backup, ends
those sessions in Dédalo, but their media access markers stay valid at the web server for up to
the absolute session lifetime. The guide describes how to remove them at the same time. See
[Media protection](./administration/configuration/media_protection.md#the-auth-cookie).
