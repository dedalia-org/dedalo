---
title: The root installer, the --refresh-units verb and the health watchdog can no longer be stalled or blown up by what the service user controls
type: security
audience: admin
date: 2026-12-11
---
Hardening against a compromised instance account (code running as the service user).
Root-run pieces that waited on, or read, something that account controls now bound it
in time and in bytes:

- **The production installer's host steps** return at their timeout even when a process
  that left the step's process group keeps the command's output open (the output is
  closed after a short grace, and the step says so), and a command's output line is cut
  at 64 KiB instead of growing without limit.
- **`--refresh-units`** kills a root command's whole process group at its bound, so a
  script's helper (for example the copy of the media rules) never keeps running as root
  after the verb reported the timeout. Its commands also run with the installer's fixed
  environment, never the operator's.
- **The health watchdog** (it runs as root every 30 s) reads the boot marker, the code
  update sentinel, the `.env` fallback and the `/health` answer only as small regular
  files or bodies: a FIFO, a huge file or a symbolic link reads as "no marker" / "no
  pending update", so the server is restarted rather than skipped or rolled back. Both
  watchdog units now carry `TimeoutStartSec=300`, so a probe that hangs anyway fails and
  the timer fires again — before, one stuck probe silently switched automatic restart
  and rollback off.
- **The installer's first-backup check** (`host_backup_verify`) reads the instance's
  `LAST_OK` verdict only as a small regular file: a FIFO, a link or an oversized file is
  "no verdict" (the step fails, it never hangs).
- **`install.sh`**, run as root in a checkout another account owns, installs the
  installer's dependencies as that owner in a new session with no access to root's
  terminal; its output is shown once it ends, with control characters removed.

Installer-managed hosts get the new watchdog script and units with `--refresh-units`; a
hand-installed host installs the root-run scripts and the unit templates again, as after
any update ([Upgrading](./install/upgrading.md)).
