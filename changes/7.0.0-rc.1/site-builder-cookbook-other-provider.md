---
title: Site builder: a host is not provisioned with an agent it cannot run
type: fixed
audience: admin
date: 2026-12-23
---
The cookbook had a recipe for another model provider through OpenCode, and `provision apply` accepted it,
but every session on that host was then refused. A declaration whose `agent.driver` is `opencode` or `pi` is
now refused when it is provisioned, and the cookbook says that only Claude Code runs there today. If your
declaration names one of them, change it to `claude_code` before you run `apply` again.
See [Using another model provider instead of Claude](./administration/site_builder_cookbook.md#using-another-model-provider-instead-of-claude).
