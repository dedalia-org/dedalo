---
title: Publication host: root's audit rotation runs from its own copy, never from the agent's tree.
type: security
audience: admin
date: 2026-12-11
---
The hourly audit-rotation job runs as root. It used to run the agent's checkout with the
installed Bun, so an account able to change a file in `agent_dir`, or the Bun binary, could
run code as root. `apply` now copies the rotation code and a verified Bun into
`/var/lib/dedalo_publication_host/_host/audit_rotator/<instance>/`, root-owned, and the job
runs only that copy. `apply` refreshes the copy whenever the agent's code changes. It also
refuses an `agent_dir` that holds any file or directory owned or writable by an account
other than root, and names the `chown`/`chmod` that fixes it. The command that checks the
audit chain by hand changed to match: see the publication host operations guide.
