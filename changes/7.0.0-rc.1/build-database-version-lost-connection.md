---
title: Build database version: a lost connection is no longer reported as a failed build.
type: fixed
audience: admin
date: 2026-12-24
---
When the connection that follows the build was cut, the panel said the build had ended without a result while it went on in the server. It now says the build may still be running and offers a button to follow it again.
