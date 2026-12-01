---
title: Publication-host init no longer says a stopped MariaDB's socket was found
type: fixed
audience: admin
date: 2026-12-01
---
With MariaDB installed but stopped, `provision init` said the MariaDB socket file was "found on
this server" and that a MariaDB "answers on this server", although no socket file existed. It now
says where the distribution's MariaDB puts the socket file once it runs, and that none is there now.
