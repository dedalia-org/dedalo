---
title: The site builder's `provision remove` refuses while a site dropped from the declaration is still on the host, and reloads the web server the host actually runs.
type: fixed
audience: admin
date: 2026-12-16
breaking: false
---
A site removed from `sites[]` before a decommission kept its vhost and webspace, and `provision remove` reported the instance decommissioned while that site stayed online. The removal now refuses, naming each such vhost and printing how to retire it by hand; `--purge-published` does not override it. The printed retirement now also moves the vhost file out of the vhost directory, not only its enabled link, so `check` and `apply` stop reporting the site once the steps are followed. The removal's reload uses the web server unit the host has (`httpd` on RHEL), where it used to assume `apache2`. When the site builder moves files to a site's own account, it now refuses a workspace file that has a second hard link instead of changing it. See [the site builder guide](./administration/site_builder.md).
