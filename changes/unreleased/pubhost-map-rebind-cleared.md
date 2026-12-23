---
title: `provision apply` lets a work system whose media folder changed push its media map again.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
On an nginx publication host with the shared media map, a work system whose media folder changed was refused with *rebind*, and the remedy the panel gives (`provision apply` of that instance) changed nothing. Now that `apply` clears the old folder of that one instance, and of an instance no longer declared on the host; the next **Apply media rules** is accepted. A sibling instance that fills the shared directory with files can no longer make `apply` empty this instance's own part of the map.
