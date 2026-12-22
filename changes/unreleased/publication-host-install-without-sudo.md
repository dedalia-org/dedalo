---
title: The publication host's agent no longer uses `sudo`.
type: changed
audience: admin
date: 2026-12-22
---
The agent gets its few rights from its own service units and polkit, so the `sudo` rule the setup used to write is gone, and a server without `sudo` is fit for the guided install. The manual describes the rights the agent has today.
