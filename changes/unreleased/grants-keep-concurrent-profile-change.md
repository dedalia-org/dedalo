---
title: Creating a hierarchy no longer undoes a permission change saved at the same moment.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
Giving a user access to a new hierarchy or ontology rewrote the whole permission list of the profile from a copy read earlier. A permission removed by another administrator in between came back. The list is now read and saved under one lock.
