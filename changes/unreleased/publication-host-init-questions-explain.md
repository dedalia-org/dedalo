---
title: Publication host: the guided install's questions explain themselves and are answered with a number.
type: changed
audience: admin
date: 2026-11-28
---
`provision init`, the guided install of a publication host, used to ask its questions in its own
vocabulary: an internal name in brackets (`[web.vhost.3fa9…]`), answers to type as codes (`act`,
`manual`, `skip`), no word on what each answer did, and summaries made of counts and of those
names (*skipping leaves required items undone: web.logs, init.keep_ref*).

Now every question states **why it matters** and lists its answers **numbered**, each with
**what choosing it does**, and marks the recommended one (long lines are wrapped here):

```text
add the instance's include to /etc/apache2/sites-enabled/museum.org.conf
  Why: the site serves the Publication APIs, and protects unpublished media, only once its
       web server block loads the file init manages. This is the one edit init makes to a
       file of yours: two lines
  1) Add the two lines (recommended, asks you to type yes)
       init adds the two lines shown above to /etc/apache2/sites-enabled/museum.org.conf,
       keeps a backup, tests the web server's configuration and reloads it. If the test
       fails the file is put back exactly as it was
  2) I'll do it by hand
       you add the two lines yourself (they are shown above) and reload the web server.
       init does everything else now; run it again afterwards so it can check the result
Your choice [1-2, Enter = 1]:
```

- **Type the number, or press Enter** for the recommended answer. A question init cannot
  recommend an answer to says so, and waits for a number.
- **A typed `yes` is asked only** before init edits a file of yours (the vhost, hand-written
  lines in it, a hand-placed nginx map, the label of your media directory) and before it removes
  the sealed pairing package. An SELinux boolean or a fapolicyd setting is now an ordinary
  numbered choice: its text says that it applies to every site on the server.
- **The summary names what is left**, by title: *init will do: … . you decide: … . only you can
  do: …*. Refusals name the things too, and give the `--decide` line for each open question.
- **The group question** now says which group it is: the group the account that runs Dédalo
  already has. It says that init never creates it, and names the account to read it from.

**Scripts:** `--decide <item>=<answer>` and `--yes` work as before, with the same item names and
answer codes; each question prints its own `--decide` line. A script that drives the terminal
prompt itself must answer the new prompt (`Your choice [1-2, Enter = 1]:`, then `type yes to
confirm` where it is asked) instead of typing a code after `choose … (default …)`.
