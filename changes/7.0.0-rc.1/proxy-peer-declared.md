---
title: The client address is believed only from the reverse proxy — the engine's socket is no longer open to every local account.
type: security
audience: admin
date: 2026-12-20
breaking: true
---
The engine takes the client's address from the `X-Forwarded-For` header the reverse proxy sends, and uses it for the per-address login limit and in the activity records. It believed that header from anything that connected to its unix socket, and the socket was open to every account on the server, so any local account could choose its own address. With `TRUSTED_PROXY_TRANSPORT=tcp` it believed it from every TCP peer.

The socket is now open only to the engine's account and the socket's group (mode `0660`). The installer's services and the container stack already put the web server in that group, so nothing changes for them. If your proxy runs in another group, set `SERVER_UNIX_SOCKET_GROUP`. If the engine finds that any account can still reach the socket, it keeps serving but ignores the header and says so in the start-up log.

**Action needed on an install set up by hand** (not by the installer or the container stack) whose web server is not in the engine account's group — for example one still using the default socket `/tmp/dedalo_ts.sock`: before updating, add the web server's account to that group, or set `SERVER_UNIX_SOCKET_GROUP` to a group both share. Otherwise every request answers 502 after the update while the engine itself reports healthy. A `SERVER_UNIX_SOCKET_GROUP` that names no group, or a group that does not hold the engine's account, stops the server at start-up with a message saying so.

**Action needed with `TRUSTED_PROXY_TRANSPORT=tcp`:** list your proxy's addresses in the new `TRUSTED_PROXY_ADDRESSES` (addresses or CIDR blocks). The header is believed only from them, and the server refuses to start with `tcp` and no address listed.
