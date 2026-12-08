---
title: Unpublishing a record never reports success it cannot prove
type: fixed
audience: admin
date: 2026-11-30
---
Four ways a withdrawn record could stay on the public site while the publication log said
it was unpublished are closed. A publication database the engine's account is denied
(after a credential rotation or a lost grant) no longer counts as "nothing published
there": the unpublish stays pending and is retried. A pending unpublish is no longer
carried out for a record that is publishable again by the time it is retried (restored
from the Time Machine, or flagged for publication again); it is set aside instead. A
publication run that removes a record's rows but cannot withdraw its media markers now
reports the error and leaves a pending unpublish, instead of finishing "OK" with the media
still served. A pending unpublish whose publication element no longer publishes the
section is reported as unsettleable instead of being retried forever. See
[native engine](./diffusion/native_engine.md).
