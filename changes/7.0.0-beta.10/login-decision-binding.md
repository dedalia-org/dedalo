---
title: A login that overlaps a deactivation or password change no longer opens a session
type: security
audience: admin
date: 2026-11-30
wc: WC-2026-11-30-login-decision-binding
---
Checking a password takes a moment. If an administrator deactivated an account, or its password was
changed, during that moment, the login could still open a session, and that session outlived the
change. Now a login opens a session only if no revocation happened while it was checking; otherwise
it is refused. Related fixes: a correct password on a deactivated account now counts as a failed
attempt for the login throttle; while the server is in maintenance mode, every login except root's
gets the maintenance message whether the password is right or wrong, nothing is written, and the
refusal leaves the account's failed-attempt count as it was (it no longer resets the lockout); and the
automatic upgrade of an old password hash at login can no longer overwrite a password changed in the
same moment.
