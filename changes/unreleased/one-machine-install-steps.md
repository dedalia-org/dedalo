---
title: "Installing a publication host on the same server is now five numbered steps, each with one complete command to copy."
type: changed
audience: admin
date: 2026-12-29
wc: WC-2026-12-29-one-machine-install-steps
---
**Maintenance → Publication hosts** showed one long block that mixed explanations, configuration and commands. You had to find the address of your Dédalo version and its checksum yourself.

The panel now shows five steps, each with its own **Copy**, and fills in every value: the version, its address on the code server this Dédalo updates from, and the file paths. The installer is taken from the checked download, so there is no folder to look for. If no configured code server has your version, the panel says so and shows what each server answered. See [Run the steps](./install/publication_host_one_machine.md#run-it).
