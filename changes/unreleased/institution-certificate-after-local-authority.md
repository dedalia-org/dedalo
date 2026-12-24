---
title: Changing a local certificate authority for your institution’s certificate no longer makes the renewal fail every day.
type: fixed
audience: admin
date: 2026-12-24
---
After `dedalo-tls-rotate.sh --mode existing`, the daily renewal of a local-authority installation failed and told you to create a new local authority. It now finds nothing to renew and says until when your certificate is valid; it fails only once that certificate has expired. If you made that change with an earlier version, run the same `--mode existing` command once more. The [command for a production installation](./install/production.md) is now in the manual.
