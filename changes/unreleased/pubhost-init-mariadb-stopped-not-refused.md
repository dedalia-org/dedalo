---
title: A MariaDB that is not running no longer sends the guided install of a publication host down the by-hand path
type: fixed
audience: admin
date: 2026-11-30
---
When MariaDB stopped while the guided install was creating the read-only account (*ERROR
2002*), the install reported that MariaDB had refused it, and the next run asked whether to
create the account by hand, recommending typed SQL and a password of your own. Nothing had
been refused. The install now says that MariaDB is not running, names the command that starts
it on this server, and the next run creates the account by itself without a question. Only a
real refusal by MariaDB still offers the by-hand way
([MariaDB refuses what init sends](./install/publication_host_one_machine.md#mariadb-refuses-what-init-sends)).
