---
title: "Correction: after an in-app update, old database dumps are pruned only once the units are re-rendered, and nothing warns before that."
type: fixed
audience: admin
date: 2026-12-11
breaking: true
---
The 7.0.0-beta.10 note on pruning old database dumps said that a unit written before that release reports a failure until the units are re-rendered. On an install made by the installer this is not true. The units run root-owned copies of the backup scripts, and an in-app code update replaces neither those copies nor the unit settings that turn pruning on. So the nightly job keeps every dump, prunes nothing and reports success, and the disk keeps filling. **Action:** after updating in-app from a release before 7.0.0-beta.10, run the installer's `--refresh-units` as root once for each instance ([Re-rendering the units](./install/multi_instance.md#re-rendering-the-units)). On a host set up by hand, install the scripts and render the units again. Only a host that runs the current script with an old unit or compose file gets the failure the earlier note described. See [Backup › How long the database dumps are kept](./administration/backup.md#the-nightly-backup).
