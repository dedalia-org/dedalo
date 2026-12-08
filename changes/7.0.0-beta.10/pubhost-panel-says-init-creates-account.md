---
title: The publication hosts panel no longer says that the guided install asks for a read-only account
type: fixed
audience: admin
date: 2026-11-30
---
Under **Databases the public API v2 reads**, the draft form said that the guided install asks,
on the publication server, for a read-only account of its own. Since the install creates the
databases and that account itself, the sentence now says so, in every language of the
interface, and the operations page with it. The install still asks for an account only where
it cannot create one (MariaDB on another machine, or root is not its administrator), and says
why.

The guided install's question about the default database of API v1 no longer describes it as
one of the databases the work system publishes to, which was not true of a work system that
publishes nowhere yet: it is one of the databases named for API v2.
