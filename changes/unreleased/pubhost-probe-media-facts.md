---
title: Probe media on a publication host shows its findings in words, not as raw data
type: fixed
audience: admin
date: 2026-12-01
---
In Maintenance › Publication hosts, **Probe media** printed the agent's answer as raw JSON. It now
shows the server's sentence, then one labelled line per fact (media mode, media directory, present,
read-only, the `.publication` folder, a mounted filesystem, markers readable and counted, whether
the web server's account reaches the media and which account), and the problems last, one per line.
A fact the agent could not measure is said as such.
