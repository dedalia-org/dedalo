---
title: Site builder: an instance whose name begins with another's is no longer reported as that one's undeclared site
type: fixed
audience: admin
date: 2026-12-11
---
`provision check` and `provision apply` name the vhosts of sites that were removed from a
declaration but are still served. They chose those files by name alone. On a host with
instances `ab` and `ab-x`, every vhost of `ab-x` also starts with `ab`'s prefix, so `ab`
always reported them as its own, exited with drift or a refusal, and told the operator to
retire a live site of another museum by hand. Now a file counts only when the provisioner
stamp inside it names the instance being checked. See
[the site builder guide](./administration/site_builder.md).
