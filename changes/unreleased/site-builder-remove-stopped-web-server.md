---
title: Decommissioning a site builder instance works while the web server is stopped.
type: fixed
audience: admin
date: 2026-12-25
breaking: false
---
`provision remove` failed at the reload when the web server was stopped, on every run: the virtual hosts were already deleted, and the sites' folders were never archived nor the accounts locked. It now tests the configuration, leaves a stopped web server stopped and completes the removal. A running one is reloaded as before, and a configuration that does not pass the test still stops the run. See [the site builder guide](./administration/site_builder.md).
