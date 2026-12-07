---
title: Attach-mode tools wait for a caller's lazily built surface, and recover when their destroy fails.
type: changed
audience: developer
date: 2026-12-07
wc: WC-2026-11-24-tool-open-as-attach
---
A caller can now implement `surface_ready()`. Core waits for it before every `attach()` of an `open_as: 'attach'` tool, with no timeout. A new render, the caller's destroy or a toggle-off cancels the wait. `component_geolocation` implements it: a tool that decorates the map no longer needs to poll for the map, and no longer fails when a refresh leaves the map off-screen. The component also releases the map left on a replaced node, so `caller.map` always points at the map on the page. If a tool's `destroy()` throws, the instance is now dropped and the next press builds a fresh one; before, the tool stayed blocked as "already running". See [the attach lifecycle](./development/tools/js_lifecycle.md#the-attach-lifecycle).
