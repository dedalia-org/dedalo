---
title: Site builder: `provision adopt` never assumes that drafts are public
type: security
audience: admin
date: 2026-12-23
---
`provision adopt` declared the draft sites open to everyone when the `--declare` fragment did not say
otherwise, even if the old installation kept them behind a password. It now refuses until the fragment states
`serving.preprod.auth`, and prints who will be able to read the drafts before it writes anything. **If you
adopted an installation with an earlier version, look at `serving.preprod.auth.mode` in its `instance.json`.**

The provisioner also no longer prints shell commands to be run as root over directories that an agent can
write, where a planted link could redirect them: it says in words what to do, and as which account. Control
characters in the output of a failed command are replaced before they reach the terminal.
See [Adopting an existing single install](./administration/site_builder.md#adopting-an-existing-single-install).
