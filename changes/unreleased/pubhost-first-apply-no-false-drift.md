---
title: The first apply of a publication host no longer reports a removed vhost reference.
type: fixed
audience: admin
date: 2026-11-30
---
On a first install, `provision apply` (run by `provision init`) said *the vhost reference was
removed*, although the reference had never been there: the apply writes the web include, and
init adds the reference to the virtual host after it. That is now a fact line, *does not include
… yet*. A reference that disappears after the include existed is still reported as drift.
