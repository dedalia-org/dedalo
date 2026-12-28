---
title: "`--refresh-units` keeps the Bun runtime the instance runs: after a pin moved by hand, it no longer puts the old runtime back."
type: fixed
audience: admin
date: 2026-12-11
---
[Updating the Bun runtime](./install/bun_runtime.md) moves a pin by repointing `ExecStart=` in the server drop-in. The re-render took the pin from the host registry instead, which that procedure does not touch: `--refresh-units` — offered after an update, or by another instance's re-render — wrote the old runtime back, or one the page had told you to delete, and the instance failed to start at its next restart. Another instance moved this way was also named as blocking a shared template upgrade. The pin now comes from the drop-in's `ExecStart=`, and the registry records it after each re-render. `--refresh-units` refuses, with nothing written, a drop-in line it cannot read, a pin that is neither the registry's nor the release's `.bun-version` (a move whose code update is not installed yet), and a runtime that is not installed. After moving a pin, run `--refresh-units` once the code update is installed ([Record the move](./install/bun_runtime.md#record-the-move)).
