---
title: "The one-machine publication host page now says that install.sh itself runs as root before the digest question."
type: fixed
audience: admin
date: 2026-12-11
---
The page said the source digest is confirmed before any of its code runs as root. The
install block runs `install.sh` as root straight from the release tree, which the account
that runs Dédalo can write, so `install.sh` itself runs before that question. The page now says
so and asks you to paste the block only on a release tree no other account has changed.
