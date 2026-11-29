---
title: Publication host on one machine: the guided install creates the group that may reach the agent.
type: changed
audience: admin
date: 2026-11-29
---
When the publication host is the same server as Dédalo, the two talk through a socket file that
one group may open (`engine_group`). Every account in that group can give orders to the
publication agent, so it must hold the account that runs Dédalo and nobody else.

Before, the panel proposed that account's own group, and `provision init` then refused it: the
Dédalo installer puts the web server's account (`www-data`) in that group. The administrator had
to create a group by hand and correct the draft.

Now the account gets a group of its own for this, named after it: `ded_museo_pubagent` for the
account `ded_museo`.

- **The panel proposes that name** (*Publication hosts → New*, one machine). The field is now
  called *Group for the publication agent's socket (only the Dédalo account)*, and a line under
  it says to keep the proposed name.
- **`provision init` asks, then does it**: it creates the group, adds the account that runs
  Dédalo to it, and restarts Dédalo, because a program that is already running does not get a new
  group. Dédalo does not answer for a few seconds. Press Enter to accept, or choose to do it by
  hand: init shows the three commands. With `--yes` and no terminal it is not done; answer it
  with `--decide account.engine_group=act`.
- **Nothing else changes.** The web server's account and every other group stay as they are.
  init never takes an account out of a group: when the group already holds another account, it
  stops, names that account and changes nothing. It also stops, before creating anything, when
  the draft names one of this install's own accounts as the account that runs Dédalo, or an
  account that does not exist on the server.
- When no service runs Dédalo on that server (it is started another way), init creates the group
  and adds the account, and tells you to restart Dédalo yourself.

A very long account name is shortened in the group name and ends with a short code made from the
whole name, so two accounts never get the same group. The manual install's examples and its
step 3 now use `dedalo_pubagent` and show the three commands.

A group you name yourself still works, as long as only that account is in it. init creates and
fills only the `<account>_pubagent` group. An install that is already paired is not affected.
See [the install guide](./install/publication_host.md).
