---
title: Publication host and site builder: provisioning never prints a credential written as a directive.
type: security
audience: admin
date: 2026-12-11
---
Before printing anything, `provision` on the publication host agent and on the site builder
checks that the line does not hold a credential value. That check used to catch only
`NAME=value`. It now also stops credentials written as web server or unit directives, such as
`SetEnv DB_PASSWORD …`, `fastcgi_param …`, `env[…] = …`, a request header such as
`X-Api-Key` or `Authorization`, `AuthLDAPBindPassword …`, and a key placed after
`Environment=`. When the check fires, the run stops and names the key, never the value.
