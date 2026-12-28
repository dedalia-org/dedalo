---
title: The code-server panel no longer shows the release build buttons to administrators who cannot use them.
type: fixed
audience: admin
date: 2026-12-20
breaking: false
wc: WC-2026-12-20-serve-code-capabilities
---
Building a release is reserved to the root user, but every maintenance administrator saw the build buttons and was refused on click. The server now tells the panel what the user may do, and other administrators see the release readout without the buttons.
