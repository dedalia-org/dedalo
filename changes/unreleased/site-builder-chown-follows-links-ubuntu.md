---
title: The site builder's root step never changes a folder outside a site, on Ubuntu 26.04 without its updates too
type: security
audience: admin
date: 2026-12-27
---
Ubuntu 26.04 first shipped a `chown` that follows a link to a folder even when it is told not to. On such a host, the account of a site's agent could plant a link in its workspace and have the next `provision apply` give another folder of the server to that site; and `provision check` never became clean. `provision apply` now tries the command on a scratch folder first, uses the GNU one when the system's fails, and stops with the package to update when neither is right. Keep the system updated all the same.
