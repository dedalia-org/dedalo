---
title: Publication host install: the guided install ends by fetching every public address through the web server, and says what to do about each one that does not answer.
type: added
audience: admin
date: 2026-11-29
---
The guided install of a publication host (`provision init`) ended with *converged*. Whether
the public APIs really answered was left for you to find out in a browser, at addresses you
had to work out.

- **The last screen proves the result from outside.** init now fetches every public address
  of the site's APIs through the web server of that host, as a visitor's browser would, and
  prints each one with what it answered: API v2's health answer, its documentation page, the
  OpenAPI description, the Swagger UI and Scalar pages with every style sheet and script they
  load, and API v1's documentation page when the host serves it. An address that does not
  answer as it should says what is wrong and what to do. Nothing leaves the machine, and a
  redirect is reported (without its query), never followed. Each address has its own timeout,
  and each part of the screen is printed even when another could not be built. They are the addresses the *Publication server API*
  panel's documentation buttons open. See
  [the last screen](./install/publication_host_init.md#the-last-screen).
- **A first install says so.** Before the work system has pushed an API release there is
  nothing to fetch: init lists the addresses, says the APIs are not installed yet and that
  **First use** pushes them. Run the same command again afterwards to see them fetched.
- **The read-only account is checked.** After writing the API configuration, init asks
  MariaDB what the account you typed may do. Anything beyond reading is a warning that names
  the privilege and prints the `REVOKE` statement, and so is reading more than the databases
  the draft names (every database, another one, or a name pattern). An account that does not
  exist yet is only a note. The password reaches the MariaDB client in a file only root
  can read, removed even when the run is stopped; one a killed run left is removed by the next.
- **Every stop links its fix.** Under each decision and at the end of each refusal init
  prints the address of its entry in the
  [troubleshooting page](./install/publication_host_troubleshooting.md#init-items).
- **`--questions`** lists every question a host would be asked, with why and what each answer
  does, without changing anything.
- **A name already registered is asked about.** When the work system already holds the name
  for another agent, a run on a terminal asks whether to replace it (confirmed by typing
  `yes`) instead of stopping.
- **API v1's entity name is no longer the instance name.** The work system writes its own
  entity name into the draft and init uses it.
- **The panel's pair command is complete.** *No publication host is paired* used to show
  `sudo -u <engine user> bun run …`, which a shell cannot run as pasted. It now shows the
  account, the Bun and the directory of this installation.
