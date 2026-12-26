---
title: The guided publication host install pairs again when the token or the name changed.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
After the service token was rotated, a re-run on one machine still said the host was paired, and every publication was refused until you paired it by hand. `init` now sees that the token is not the one it paired with, or that `--pair-name` gives another name, and pairs again. It asks before replacing what the work system holds. A later run without `--pair-name` keeps the name in use. See [rotating the token](./install/publication_host_operations.md#rotating-the-token).
