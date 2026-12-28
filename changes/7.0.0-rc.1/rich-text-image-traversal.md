---
title: The rich-text image migration can no longer be tricked into publishing a file from outside the web image folder.
type: security
audience: admin
date: 2026-12-11
---
The *rich text images* maintenance repair copies the images a text embeds into keyed, publishable names. An editor could write an image address with an encoded `../` in a text, and the repair, run by the root user, copied whatever file that address reached — another record's master, or the server's private settings — into the public web image folder. Image addresses are now decoded before they are judged, any address that leaves the web image folder is ignored, and the repair copies only regular files that sit directly in that folder (never a link).
