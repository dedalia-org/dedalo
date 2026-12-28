---
title: When the web server of a publication host stops at a rules reload, the panel says the rules were put back.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-publication-host-rules-rolled-back
---
Before, root's service on the host put the previous media rules back and started the web server again, but the answer still named the new rules as applied, with a reload pending: applying them again brought the server down again. Now **Apply media rules** fails and says that the previous rules stand and whether the web server is running (`reload_failed_rules_restored`) or down (`reload_failed_web_server_down`). A rules file the agent wrote itself, on a host set up by an older version, is no longer trusted as applied: `provision apply` takes it over as root after checking it, or removes it, and the next push writes it again.
