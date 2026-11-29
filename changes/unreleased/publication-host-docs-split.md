---
title: The publication host guide is split into one page per path, and every item the guided install reports has its own entry in Troubleshooting.
type: changed
audience: admin
date: 2026-11-29
---
The publication host guide was one long page. It is now a short
[hub](install/publication_host.md) that sends you to your path, and the pages it links:

- **[One machine, from the panel](install/publication_host_one_machine.md)**: the common case.
  Copy the block from the panel, run it, answer the questions, then open the public URLs to see
  that it worked. It explains how a question is asked (numbered choices, *Why:*, what each
  choice does), the read-only database account of the public APIs with its exact `GRANT`, the
  group of the agent's socket, and a verified release against an unreleased build.
- **[Two machines](install/publication_host_two_machines.md)**: the kit, the firewall, and
  the pairing through the sealed package.
- **[Manual install reference](install/publication_host_manual.md)**: steps 0 to 10 by hand.
- **[Troubleshooting](install/publication_host_troubleshooting.md)**: every item the guided
  install (`provision init`) can report has an entry under its id (`host.os`, `pair.engine`,
  …), with what it means and how to fix it. The page also covers the prompts *no option is
  recommended (…): type a number* and *type yes to confirm, anything else to go back*.
- The pages the paths share: [how it fits together](install/publication_host_concepts.md),
  the [guided install reference](install/publication_host_init.md),
  [RHEL, Rocky and Alma](install/publication_host_rhel.md) and
  [running a publication host](install/publication_host_operations.md).

No fact was removed. A link to the old page still opens the hub.
