---
title: Checking the publication database no longer ties up the connections publishing needs.
type: fixed
audience: admin
date: 2026-12-20
breaking: false
wc: WC-2026-12-20-public-tier-scan-too-slow
---
The public-tier reconcile (and the diffusion info panel) asked each MariaDB publication database a question with a five-second timer on Dédalo's side. When the database was slow, Dédalo stopped waiting but the question kept running on the database, holding one of the few connections that publishing and unpublishing share; each further table and each run started at the same time added another. The time limit is now enforced by the database itself, which ends the question and frees the connection; a table the database cut off is reported by name while the database's other tables are still checked, and a database that does not answer is not asked again for its other tables in the same run; reconcile runs wait for each other; and the info panel's reachability check is shared by panels opened at the same time.
