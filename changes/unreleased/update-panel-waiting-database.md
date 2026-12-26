---
title: The Update panel follows a server that waits for its database and shows an update that needs a restore.
type: fixed
audience: admin
date: 2026-12-24
---
If the server restarted while the database did not answer, the panel said after two minutes that the server did not come back. It now says that the server waits for its database, and goes on when it answers. An image update whose previous version also had problems kept the panel waiting up to two hours; it now shows the recorded result. The last update can also be shown as *needs a restore*, with what to do and the folder of the previous code. In **Update ontology**, the confirmation names the local ontologies that would be overwritten even when the list of the server could not be read before.
