---
title: The developer documentation no longer teaches the removed API response shape with `result`, `msg` and `errors`.
type: fixed
audience: developer
date: 2026-11-30
---
Many code samples and descriptions in the developer manual still showed API answers as `{result, msg, errors}`, refusals as an HTTP 200 answer with `result: false`, and client code reading `api_response.result`. None of that is sent any more: a successful answer carries its payload in `data`, and a refusal comes with an error status and a code in `error.code`. Code copied from those samples read a field that is always empty. Every sample now shows the current answer: the tool references, the client and component pages, the permissions and AI assistant pages, and the media example. Client samples use `response_data()` and `request_failed()`. A documentation check now refuses the old shape.
