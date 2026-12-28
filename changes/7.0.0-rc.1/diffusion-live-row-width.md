---
title: A publication whose table holds old wide columns now stops with a clear message instead of an unexplained failure.
type: fixed
audience: admin
date: 2026-12-17
wc: WC-2026-12-17-diffusion-table-too-wide
---
A table in the publication database keeps the columns of fields that were renamed or removed. When new columns would take that table past MariaDB's row size limit (65,535 bytes, where each `VARCHAR(n)` column reserves 4 × n), every publication of the element failed with an unexplained error, sometimes after part of the table had already been changed. The publication now stops before changing the table, as `diffusion.table_too_wide`, and its report names the old columns to drop on the publication database. See [Diffusion data flow](./diffusion/diffusion_data_flow.md).
