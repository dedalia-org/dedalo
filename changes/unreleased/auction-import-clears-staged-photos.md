---
title: Auction import no longer keeps a copy of every downloaded photo.
type: fixed
audience: admin
date: 2026-12-24
---
Each lot left its photo, and the halves of a pair that failed, in the tool's upload folder of the user
for ever. They are removed when the lot is done. The files left by earlier imports can be deleted by
hand: `numisdata_acquisition` inside each user's upload folder.
