---
title: Checking that an image file name is not already used no longer reads the whole section, so large imports of named images are faster.
type: changed
audience: admin
date: 2026-12-23
---
The check runs for every saved, uploaded or imported file name. It now uses an index. After the update, the server builds that index in the background on the content tables while it is already working; until it is ready, the check gives the same answer at the old speed.
