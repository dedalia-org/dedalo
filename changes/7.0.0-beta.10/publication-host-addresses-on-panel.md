---
title: Publication host install no longer asks for the MariaDB socket file it found, and the panel lists every public address init fetched.
type: changed
audience: admin
date: 2026-11-29
wc: WC-2026-11-28-publication-api-docs-from-pairing
---
- **Not asked what the server already says.** When `provision init` finds the local MariaDB
  socket file, it states it (*API v2 reaches MariaDB through the socket file …, found on this
  server (not asked)*) instead of asking you to confirm it. It still asks when it finds none,
  or when you chose the network for API v1. A one-machine install from the panel's draft now
  asks five questions instead of six.
- **The panel shows the addresses.** Maintenance › Publication hosts lists, on each paired
  host, every public API address init's last screen fetches (health, documentation, OpenAPI
  description, the Swagger UI and Scalar pages and their files, API v1's documentation when
  served), each one a link, so you never have to work out a path.
- **The same origin on both sides.** When the site's web server block listens on another port
  (8443) or without TLS, the panel now opens the addresses init fetched (`https://museum.org:8443/…`,
  `http://museum.org/…`), not `https://museum.org/…`: init passes the origin it judged to the
  pairing command (`--public-url`, also in every pairing command it prints), and the first
  pairing records it. A host already paired keeps its public URL; change it in the panel.
