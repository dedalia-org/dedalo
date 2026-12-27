---
title: The site builder's agents and builds share a memory and processor limit, and two builds run at once. Run `provision apply` for each site builder instance.
type: changed
audience: admin
date: 2026-12-26
breaking: true
wc: WC-2026-12-26-site-builder-build-queue
---
Each agent turn and each build already had its own limit, but nothing limited all of them together, so several at once could take the memory the database needs. Now all the runs of a museum share 6 GB of memory and six cores, and never more than half of the machine's memory. They use no swap. The limit is each museum's own: on a server with one museum, half of the memory stays for the database and the other services, but two busy museums may together use all of it, so size a shared server for that. Two builds run at once; up to eight more wait in order. The tool shows the place of a waiting build and can cancel it.

After the update, replace the provisioner's copy and run `provision apply` for each instance. Until then its site builder starts no agent turn and no build, creates no site, and refuses to delete a site that has been built (nothing is removed). Its log names the limit that is missing.
