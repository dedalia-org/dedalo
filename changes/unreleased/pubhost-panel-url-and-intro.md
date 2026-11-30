---
title: Publication hosts panel: a public URL is read as typed, and the empty panel points to the install that pairs by itself
type: fixed
audience: admin
date: 2026-11-30
---
A public URL typed after the form's proposed `https://` could reach the server as
`https://https://…` and be refused. The server now reads what was typed: with or without a
scheme (`www.museum.org` is `https://www.museum.org`), a scheme repeated in front of another
is dropped, `http://` is kept, and any other scheme is refused by name.

With no host paired, the panel said *Pair one on this server with* a command that had no
arguments, next to a draft that pairs itself. It now names **New publication host** first, and
says of the command what it is: the way to pair an agent installed by hand, which lists its own
arguments when run as it is.
