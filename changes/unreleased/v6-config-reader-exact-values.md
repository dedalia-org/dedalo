---
title: The migration of a v6 configuration no longer copies a wrong value.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
The reader of the v6 configuration files got some values wrong without saying so: a text in double quotes with escapes or with a variable inside, an octal number such as `0750`, and a constant defined under a condition without braces. Escapes and octal numbers are now read exactly. A value that the file alone does not give is reported for you to fill in, never guessed. See [Migrating from v6](./install/migrating_from_v6.md).
