---
title: Publication-host init checks whether Dédalo was restarted with the agent's group
type: fixed
audience: admin
date: 2026-12-01
---
Where no service runs Dédalo, every run of `provision init` after the one that added the Dédalo
account to the agent's group said that init could not see a restart and that the work system's
panel showed the host as unreachable. It said so even after Dédalo had been restarted with the
group and the panel showed it reachable. init now looks at the running Dédalo processes of that
account (a `bun` process working in the work system's checkout) and the groups each holds:
- if every process has the group, nothing is said;
- if one does not, init names its process id and repeats how to restart Dédalo;
- if init finds none, or cannot read the processes, it says exactly that.
