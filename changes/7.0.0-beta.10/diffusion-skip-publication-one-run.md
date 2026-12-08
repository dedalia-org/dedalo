---
title: "Ignore the publication status" now applies to one publication run only, and only for global administrators.
type: fixed
audience: user
date: 2026-12-06
wc: WC-2026-12-06-diffusion-skip-publication-boolean
---
The publication tool's "Ignore temporarily the publication status when publishing" box was
remembered by the browser. Once ticked, a later publication from the same browser could put
records marked "not published" on the public site without anyone ticking it again. The box now
starts unchecked every time the tool opens, is not remembered, and unchecks itself when a run
starts. It is shown only to global administrators, the only users the server honours it for.
