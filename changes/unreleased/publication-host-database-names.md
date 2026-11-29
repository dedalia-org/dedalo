---
title: Publication host install: the draft names the databases; the database account is asked once, read-only, with the statements that create it.
type: changed
audience: admin
date: 2026-11-29
---
The public APIs of a publication host read the published data from MariaDB. Until now the
guided install (`provision init`) asked for everything about it, twice when the site serves
v1 and v2, with no word on what kind of account to give.

- **The draft carries the database names, and only the names.** In *Maintenance → Publication
  hosts → Create a draft*, **Propose** fills in the MariaDB databases this Dédalo publishes to,
  and says which exist: keep the ones the website serves. Leave the field empty and the
  install asks for the names, as before. A draft never holds a database account or password.
- **The install no longer asks for what the draft says.** It shows the names as facts.
- **One read-only account for both APIs.** The install explains that the account is the public
  APIs' own, not the one Dédalo uses, and that it must only be able to read: if its password
  ever leaked, nobody could change or delete what is published. It is asked once. For v1,
  Enter keeps the same account and its password is not asked again.
- **The statements to create it are printed** before the password is asked, with your account
  and database names: `CREATE USER` and one `GRANT SELECT` per database. The
  [install guide](install/publication_host_one_machine.md#the-database-account-of-the-public-apis) has the
  same statements and how to check them with `SHOW GRANTS`.
- **Fewer questions.** A MariaDB on the same server is one question (its socket file, Enter to
  keep it). *v1 API entity* is no longer asked: it is only a name in a v1 error message, and
  the install writes the instance name. Each remaining question says why it is asked.
- **The plan says a MariaDB is needed** before any question, and whether one was found on the
  server.
- **A second run remembers the draft.** Run again without `--draft`, the install still pairs
  with Dédalo and no longer prints a pairing command with `<work checkout>`, `<engine user>`
  or a placeholder for Bun. A host you paired by hand is reported as paired, not paired again.

The install does not connect to MariaDB, so it does not check that the account is read-only:
run `SHOW GRANTS` as the guide shows.
