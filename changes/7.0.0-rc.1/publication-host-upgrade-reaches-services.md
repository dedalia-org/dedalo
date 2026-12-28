---
title: Updating the publication host's agent with the guided install takes effect in one run.
type: fixed
audience: admin
date: 2026-12-22
---
When an update changed only the agent's code or its Bun runtime, the guided install replaced the files and restarted the services on their previous copy, and reported that everything was right. It now renews the copy the services run in the same run.
