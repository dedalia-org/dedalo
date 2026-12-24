---
title: A lost publication domain is noticed also after the publication ledger was pruned.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
wc: WC-2026-12-23-diffusion-withdrawal-doors
---
If `DEDALO_DIFFUSION_DOMAIN` is lost from the configuration, deleting a published record keeps the withdrawal pending until the domain is back. To know that the installation had published, Dédalo looked for a publication in its ledger, and `DEDALO_DIFFUSION_LEDGER_RETENTION_DAYS` could have removed all of them: the deleted record then stayed public, and nothing said so. The newest publication row is now never pruned, and files of published media also count as proof.
