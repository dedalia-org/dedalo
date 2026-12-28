---
title: Numismatic and bibliographic acquisition imports no longer merge distinct auctions or persons whose names happen to join alike.
type: fixed
audience: user
date: 2026-12-16
---
Inside one import batch, the numismatic acquisition tool remembered each auction by its house and number joined with a space, and the bibliographic one remembered each person by surname and given name joined with a bar. Two different auctions such as house "Kuenker", number "Auction 5" and house "Kuenker Auction", number "5" were therefore treated as one, and a lot could be linked to the other sale's auction or skipped as already imported; two authors could likewise become one person. Each pair is now kept as a pair.
