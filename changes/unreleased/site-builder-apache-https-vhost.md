---
title: Site builder: with Apache and Let’s Encrypt, changes to a site reach its HTTPS address
type: fixed
audience: admin
date: 2026-12-23
---
The HTTPS virtual host of an Apache site was a copy certbot made once. Moving a site's directory took its
public address down, and later changes to its access rules or security headers never reached it, while
`provision check` said "converged". The provisioner now writes the HTTPS virtual host itself.

If you obtained the certificate with certbot's Apache installer, its copy is still read first. `check` and
`apply` name it and exit with an error until you retire it, after running `provision apply`: follow
[Obtaining the certificate](./administration/site_builder.md#obtaining-the-certificate-under-letsencrypt).
