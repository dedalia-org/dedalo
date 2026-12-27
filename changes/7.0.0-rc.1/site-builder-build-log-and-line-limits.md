---
title: "Site builder: a build or an agent that writes endless output is stopped, with its reason."
type: changed
audience: admin
date: 2026-12-23
breaking: false
---
One build keeps up to 16 MB of output (less if the site's disk quota is smaller); past that it ends as failed and the log keeps the last output. An agent that writes a single line longer than 8 MB is stopped, and its work so far is kept. Before, one build's log could fill the site's whole quota, and such a line was held in the memory of the service all sites share.
