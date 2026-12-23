---
title: The Apache configuration supplied with the Publication API v2 loads.
type: fixed
audience: admin
date: 2026-12-22
---
The supplied `dedalo_api.conf` had a directive Apache does not allow there, so Apache refused its whole configuration and could not start again with the file enabled. The timeouts are now set where Apache accepts them. If you copied the earlier file, replace it, then run `apachectl configtest` before you reload.
