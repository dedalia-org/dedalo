---
title: "A user can no longer make an editing preset owned by another user."
type: security
audience: user
date: 2026-12-06
breaking: false
wc: WC-2026-12-06-preset-owner-locator
---
Saving an editing preset with another user as its owner is now refused, unless a global
administrator does it. Before, a user could plant a preset in another user's name and later
read the search state that user saved into it.
