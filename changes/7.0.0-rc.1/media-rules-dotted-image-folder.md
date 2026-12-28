---
title: An image folder with a dot in its name no longer hides published media.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
With a folder such as `/image.v2` in `DEDALO_IMAGE_FOLDER`, the script that copies the media rules to the web server refused the correct rules. The Docker stack then hid published media from visitors, and on other servers a change of the media access mode did not arrive.
