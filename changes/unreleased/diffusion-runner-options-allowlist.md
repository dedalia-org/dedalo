---
title: A publication request can only set the run options the server allows
type: security
audience: admin
date: 2026-11-30
wc: WC-2026-11-30-diffuse-options-allowlist
---
The options stored with a publication run are now built by rule instead of copied from the
request: the relation depth (clamped to the server's ceiling), the publication-state bypass
(global administrators only) and nothing else. Any other option a request sends is dropped.
The test-only "stub" run, which publishes nothing yet reports the run as finished, is
accepted only inside the test suite; a production engine refuses the request with an error
and refuses it again when the run starts.
