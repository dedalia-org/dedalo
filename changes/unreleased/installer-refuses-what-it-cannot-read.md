---
title: The installer refuses when it cannot read an account's groups, an Apache alias or the Docker volumes, instead of assuming there are none.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
Three checks took *could not read* for *nothing there*. On the production route, an existing service account whose groups could not be read, or that has a group with a space in its name (common with a directory service), passed the check for privileged groups. On Apache, an address that another site answers through `ServerAlias`, wildcards included, was not seen as taken. On the Docker route, a failed volume listing was read as a new machine. Each one now stops the install, before any change, and says what could not be read or which site has the address. See [Troubleshooting](./install/troubleshooting.md).

On Apache with a plain-HTTP port other than 80, the redirect to HTTPS now goes to the right port. When an `--abort` removes the site file but the web server cannot be reloaded, the next `--abort` tries the reload again instead of reporting success.
