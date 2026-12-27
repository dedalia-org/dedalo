---
title: The guided publication host install sees the other sites in a home, and the virtual host that answers by an alias.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
`init` could take as a site's own home a directory another site is served from, and offer to give it to root without naming that site. It now looks at every virtual host of the server: it does not choose such a directory by itself, and on a first install it stops when you set one, naming the other site. When your domain is only a `ServerAlias` of a virtual host, `init` now names that virtual host instead of saying only that there is none.
