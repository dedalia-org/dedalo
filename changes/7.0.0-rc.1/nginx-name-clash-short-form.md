---
title: The installer sees a server name nginx declares as `.museum.org` or in quotes.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
`.museum.org` is nginx's short form of `museum.org` and every name below it. The installer read it as another name, so it could write a second site for a name that was already served, and nginx ignored one of the two. It now refuses the clash before any change.
