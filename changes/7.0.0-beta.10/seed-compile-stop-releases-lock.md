---
title: A stopped seed compile no longer keeps the cluster-wide compile lock.
type: fixed
audience: admin
date: 2026-12-04
---
Before, stopping a Build database version job could leave its lock session running, and every later compile on the same PostgreSQL cluster was refused as "another seed compile is running". Now a job that is already stopped never takes the lock. A stop during the compile releases it within seconds: the lock session is unlocked and closed, and it is killed if it does not exit. The job then reports that the compile was stopped and the seed was not replaced.
