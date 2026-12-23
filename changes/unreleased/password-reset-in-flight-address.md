---
title: A recovery code is never sent to an address that was just replaced.
type: security
audience: admin
date: 2026-12-23
breaking: false
---
A password-recovery request that was being processed while the account's recovery email or
password changed, or the account was deactivated, could still store its code and mail it to
the old address. The request now notices the change, reads the account again and uses the
current address, or sends nothing.
