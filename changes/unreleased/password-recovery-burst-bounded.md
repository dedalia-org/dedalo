---
title: Password recovery and login can no longer be guessed faster by sending many attempts at once
type: security
audience: admin
date: 2026-11-30
---
A recovery code allowed five wrong guesses, and login has its own attempt limits, but both were
counted only after each password check finished. Many guesses sent at the same moment were all
checked before the first one was counted, so a burst could try thousands of recovery codes instead
of five. Every attempt is now counted before it is checked, and a correct code can be used only
once. The recovery request also has a per-source limit, and a source over that limit is answered
without the expensive check, so a flood of recovery requests can no longer slow every login. When
another account has set the same email address as yours, your username still recovers your account;
the server log names the accounts that share the address.
