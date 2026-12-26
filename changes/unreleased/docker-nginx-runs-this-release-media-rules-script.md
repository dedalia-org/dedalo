---
title: Docker: after an image update or its rollback, the web server follows the media rules of the version that runs.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
The script that copies the media rules knows the rules of one release, and the nginx container keeps the one it started with. After an update that changed only that script, nginx kept the previous rules, and a later change of the media access mode did not reach it. After a rollback, the older engine met the newer script, and from the next start of nginx published media was hidden from visitors. An update now recreates nginx when the script changed, and a rollback brings the previous script back or says what to do. The steps for [rolling back by hand](./install/docker.md#rolling-back-by-hand) include the checkout, the site and nginx.
