---
title: A Publication API v2 release is tried before it goes back into service.
type: fixed
audience: admin
date: 2026-12-22
---
Rolling back, or putting back a release the server already holds, now starts it in a separate copy first. One that no longer starts is refused and the running release is not touched; before, repeated failed starts could leave the service stopped. Sending the release that is already in use also starts the service again if it was down.
