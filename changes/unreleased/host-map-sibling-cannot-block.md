---
title: On a publication machine shared by several instances, one instance's agent can no longer freeze or empty the others' part of the nginx media map.
type: security
audience: admin
date: 2026-11-30
---
Each instance's agent writes its own part of the shared nginx media map into one directory. Before, an agent that had been taken over could plant 256 files there that pushed every other instance's part out of the render, which blanked their media in the edit view or froze the map for everyone, or it could take another instance's temporary file name so that instance could never update its part again. Root's renderer now counts only files that belong to a declared instance's agent, and each agent writes through a temporary file whose name cannot be guessed in advance.
