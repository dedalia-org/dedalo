---
title: Site builder: the first certificate of a site can be obtained without breaking the web server
type: fixed
audience: admin
date: 2026-12-23
---
With `serving.prod.tls.mode: letsencrypt` and nginx, the first `provision apply` wrote a virtual host that
named a certificate nobody had obtained yet, so nginx refused its whole configuration and the site could
never be set up as documented. Now that run serves only the certificate challenge, says which certificate it
waits for and exits `3`. Obtain the certificate and apply again. With Apache, the challenge is now
answered from the site's webspace, where the documented command puts it. With `files`, a certificate or key
that is not on the host refuses the run before anything is written.
See [Obtaining the certificate](./administration/site_builder.md#obtaining-the-certificate-under-letsencrypt).
