---
title: A password reset that succeeded is no longer reported as refused when the confirmation email fails.
type: fixed
audience: user
date: 2026-12-20
breaking: false
---
After resetting a password with an emailed code, Dédalo emails the account owner that the password was changed. If that email could not be sent, the reset was reported as refused (and logged as a refused attempt), although the new password was already in place. The reset now reports success, and its activity record says whether the "password changed" email was sent, could not be sent, or had no address to go to.
