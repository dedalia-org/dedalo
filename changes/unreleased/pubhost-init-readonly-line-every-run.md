---
title: Every run of a publication host's guided install checks again that the APIs' MariaDB account can only read
type: fixed
audience: admin
date: 2026-11-30
---
The last screen said *the MariaDB account … can only read (SELECT): as it should be* only on
the run that created the account. A later run could not read the APIs' configuration files,
which sit in a directory of the agent's, and left the line out without saying why. It now
reads them the same guarded way it writes them, so the check is on every run's last screen.
