---
title: A long text cut short in a list can no longer alter the page around it.
type: security
audience: user
date: 2026-12-23
wc: WC-2026-12-23-served-text-preview-data-state
---
A text written on purpose could leave its shortened version open, so that part of the next value was read
as page markup by everyone who opened the list. Shortened texts are now always closed and cleaned. A plain
`<` in a text is also kept, instead of disappearing or showing the following format codes as text.
