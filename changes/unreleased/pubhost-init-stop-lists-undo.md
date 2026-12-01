---
title: A publication-host init run that stops lists the undo of everything it created
type: fixed
audience: admin
date: 2026-12-01
---
When a `provision init` run created the database, the read-only account and the API configuration
files and then stopped, it listed no way to take them back. Its undo list now names them: the
`rm -f` of each configuration file it wrote, and the `DROP USER` and `DROP DATABASE` of the account
and the empty database it created. Nothing that existed before is in that list.

When the web server's configuration test failed, the rolled-back line now says whether the error is
in init's change or was already in a file init does not manage. The test's own words are shown under
it. If init then cannot read the server again, the stop screen still ends with what needs your action
and the re-run command, instead of a FAILED line about that reading.
