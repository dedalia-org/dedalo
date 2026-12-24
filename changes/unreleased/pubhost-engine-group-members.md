---
title: Publication host: a service account that belongs to the engine's group is refused.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
On one machine, the group named in `engine_group` opens the agent's control socket. If the agent's
account or an API's account had been added to it by hand, the public API's processes could open that
socket too, and `provision check` said nothing. The check and the apply now refuse it and print the
`gpasswd -d` command that takes the account out.
