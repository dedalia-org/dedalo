---
title: A login or recovery request with an invisible null character no longer causes a server error.
type: fixed
audience: admin
date: 2026-12-13
breaking: false
---
A login, a password-recovery request, a uniqueness check or a search whose text held a null character or a broken Unicode sequence failed with a generic server error and wrote a database error to the server log. A login now gets the usual failed-login answer and a recovery request the usual neutral answer. Other requests are refused as invalid data.
