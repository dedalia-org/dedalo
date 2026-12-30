---
title: "The installer no longer suggests using a database that already holds a project, and never finishes with a root password that cannot log in."
type: fixed
audience: admin
date: 2026-12-29
---
When the database already existed, the installer suggested `--db-mode existing` without saying that the database must be **empty**, and then refused it later. The messages now say so. If the database holds a Dédalo project, they tell you to keep it and to install it with `--project existing` ([An existing project](./install/installer_reference.md#an-existing-project)).

The last step of the installer also accepted any stored root password, including a Dédalo v6 value that v7 cannot use to log in. It now requires a password in the v7 format.
