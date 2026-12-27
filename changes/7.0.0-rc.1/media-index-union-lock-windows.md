---
title: A large unpublish no longer makes concurrent publications lose their media access.
type: fixed
audience: admin
date: 2026-12-17
---
Unpublishing a very large number of records at once (the public-tier reconcile after a database restore, for example) kept the media publication markers locked for the whole run, which could last minutes. Meanwhile every publication and every record deletion waited 30 seconds and then gave up on its media markers, so newly published records' media stayed unavailable to visitors until a later reconcile. The large run now updates the markers in small steps and lets the others in between.
