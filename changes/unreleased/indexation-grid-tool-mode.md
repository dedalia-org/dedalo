---
title: The indexation grid's tool buttons no longer open a tool restricted to another mode.
type: fixed
audience: developer
date: 2026-11-27
breaking: false
wc: WC-2026-11-27-indexation-grid-tool-mode
---
A tool restricted to a mode (`properties.mode`) is no longer bound to the indexation grid's tool
buttons outside that mode, the same rule the toolbars apply. The buttons themselves still render,
with an empty tool context and no tool name in their label (a click asks to open no tool).
