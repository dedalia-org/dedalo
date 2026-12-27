---
title: Client instances and tools now own what they register outside their DOM through a lifetime scope.
type: added
audience: developer
date: 2026-12-20
breaking: false
---
Before, a listener on `document` or `window`, an interval, a Worker or an observer started by a component or a tool lived on after the instance was destroyed unless the code removed it by hand. Now every instance has `self.scope` (ended on destroy) and `self.render_scope` (ended by the next render pass, a refresh that destroys its dependencies, and on destroy), from `core/common/js/lifecycle.js`: `listen`, `interval`, `timeout`, `worker`, `observer`, `subscribe`, `add`, `is_current`, plus `create_shared_resource` for a refcounted page singleton. Existing `self.events_tokens` code keeps working. The browser test suite now requires that opening, refreshing and destroying any component or tool leaves no listener, interval, Worker, observer or subscription behind. See [Lifetime scopes](./core/client/lifecycle.md#lifetime-scopes-lifecyclejs).
