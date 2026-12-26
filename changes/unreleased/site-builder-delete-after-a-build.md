---
title: 'Site builder: a site that has been built can be deleted'
type: fixed
audience: admin
date: 2026-12-23
---
On a server where each site has its own system user, deleting a site failed once its packages had been
installed, and the site stayed half removed. The delete now completes, takes the draft down first, and can be
run again if it is interrupted.
