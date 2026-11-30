---
title: The database sequence check repairs the core tables' id sequences again, and says so when a repair fails.
type: fixed
audience: admin
date: 2026-11-30
breaking: false
---
The *DB sequences status* check stopped repairing the id sequence of most core tables (the main records table among them): it looked the sequence up in a way that does not find sequences created as a plain column default, as the install database creates them, and still reported the repair as done. A sequence left behind its table makes the next new record fail. The check now finds every sequence it reports, and a repair that fails shows the manual fix and a failed result. See [Maintenance area](./core/areas/area_maintenance.md).
