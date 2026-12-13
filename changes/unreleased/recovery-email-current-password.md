---
title: Changing your own email now asks for your current password, and the previous address is told.
type: security
audience: user
date: 2026-12-13
breaking: false
wc: WC-2026-12-13-recovery-email-current-password
---
The email on your user record is where password recovery codes are sent. Before, anyone using one of your open sessions could change it without knowing your password, then reset your password through the recovery. Now saving a new address for your own account asks for your current password; wrong attempts count towards the same lockout as wrong logins. Whoever changes the address, you or an administrator, your other open sessions are signed out, any pending recovery code stops working, and your previous address receives a *"Your Dédalo recovery email was changed"* notice. An administrator changing another person's address is not asked for a password. See [Password recovery](./administration/password_recovery.md#changing-the-recovery-address).
