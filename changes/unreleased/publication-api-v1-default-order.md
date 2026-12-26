---
title: The publication API v1 answers requests without an order on databases published by v7.
type: fixed
audience: admin
date: 2026-12-25
breaking: false
---
A request that gave no `order` was sorted by the column `id`, which only the tables created by v6 have. On a database first published by v7 those requests failed, and a website could show no menu or pages. They are now sorted by `section_id`. A request that names `id` itself, in `order` or `ar_fields`, still needs a table that has that column.
