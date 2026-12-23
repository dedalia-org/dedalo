---
title: Site builder: an interrupted `provision adopt` can be run again from where it stopped
type: fixed
audience: admin
date: 2026-12-23
---
An adoption that stopped after it had moved a site's releases was refused by every later run, because it
still judged the old address, and copying a tree by hand across two disks, as the message asked, led to the
same refusal. Now the next run goes on from any point. It also finishes taking the old `.env` away from the
service user, which a second run used to skip, and it gives the served links to the service user, so Apache
does not answer `403`.
See [Adopting an existing single install](./administration/site_builder.md#adopting-an-existing-single-install).
