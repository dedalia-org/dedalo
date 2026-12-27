---
title: The container watchdog no longer stops an engine that restarted in place and is still starting.
type: fixed
audience: admin
date: 2026-12-18
---
Under Docker, the watchdog leaves a starting engine alone for up to one hour. It measured that hour from when the process began. On the development overlay a code change restarts the engine inside the same process, so on a container more than an hour old the next long start (a migration, a search rebuild) could be stopped halfway. The hour is now counted from the start itself.
