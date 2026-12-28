---
title: Propagating data checks the number of records in every call, and offers "Add" only where it can work.
type: fixed
audience: user
date: 2026-12-24
wc: WC-2026-12-24-propagate-total-required
---
The *Add* button was shown for radio buttons and for the model of a thesaurus term, which hold one value, and the server then
refused it: it is now hidden, as for the other single-value fields. Register the tools again if
the button is still there after the update. A call of the API that does not say how many records it
expects to change (`total`) is now refused; it was run without the check that stops a selection wider than
the one the user saw.
