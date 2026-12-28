---
title: The diffusion server panel no longer misses an update that arrives with the keep-alive signal.
type: fixed
audience: admin
date: 2026-12-11
---
The live view of the diffusion server control widget skipped a status update when it arrived
in the same chunk as the server's keep-alive line, so the panel could stay on an old state. It
now reads the stream with the same parser as the rest of the client.
