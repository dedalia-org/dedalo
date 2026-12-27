---
title: A provisioned site builder starts, creates sites and answers the engine
type: fixed
audience: admin
date: 2026-12-27
breaking: true
---
On a host set up with `provision apply`, the daemon did not start, could not create a site, and refused the engine's connection. The generated service now names its settings file, may set the modes of a site's shared folders, and puts its socket in a folder that carries the engine's group. `provision apply` ends with `0` only when the daemon is really serving, and `provision check` reports a socket the engine cannot reach. A changed memory limit now also reaches the agent runs that are already open.

**What to do**, if you have a declared instance: make root's copy of the site builder again with the new commands (its folder is now `/opt/dedalo/provision/publication/site_builder`, with a `bun` beside it), and run `provision apply` for each instance. First remove any `systemctl edit` change you made by hand to get it working: `sudo systemctl revert dedalo-site-builder@<instance>`. When every instance runs from the new copy, delete the old one, `/opt/dedalo/provision/site_builder`. An engine whose code is under `/home`, as the installer makes it, needs `engine.checkout_dir` and `engine.bun_bin` to name that copy ([the commands](./administration/site_builder.md#the-commands)).

On RHEL and its family, `apply` also gives a site's folder the label the web server can read when the host's own rules have one. Where they have none, `check` prints the two commands to run, and the engine's own `bun` is refused for the site builder, with the way to make a copy.
