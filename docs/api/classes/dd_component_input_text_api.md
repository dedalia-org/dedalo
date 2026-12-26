# dd_component_input_text_api

> See also: [JSON API v1](../dedalo_api_v1.md) · [component_input_text](../../core/components/component_input_text.md#unique) · [dispatch](dispatch.md)

The server half of the duplicate warning of a [component_input_text](../../core/components/component_input_text.md) that must be unique.

Registered actions (`src/core/api/handlers/dd_component_input_text_api.ts`): `check_hidden_duplicate`.

## How to call

- POST JSON to `/api/v1/json` with `dd_api: "dd_component_input_text_api"` and `action: "check_hidden_duplicate"`.
- The record being edited rides in `rqo.source`; the text rides in `options.value`.
- A session is required and the dispatcher's CSRF gate applies.

## check_hidden_duplicate

### Purpose

Say whether a record of the section that the user **cannot open** already holds a value. The client asks after its own search, which covers the records the user can open, found nothing.

### Accepts

- `source`: object (required)
    - `tipo`: string (required) — a `component_input_text` whose ontology properties set [`unique`](../../core/components/component_input_text.md#unique).
    - `section_tipo`: string (required), `section_id`: int (required) — the record being edited. It is left out of the comparison.
- `options.value`: string (required, not empty) — one text. A list is refused.

The value is compared whole, in any language, without regard to accents and with regard to upper and lower case. Wildcards and search operators inside it are plain characters.

### Authorization

The caller needs read access to the section, **write** access to the component, and the record being edited in their projects. Whether the component is `unique` is read from the ontology, never from the request.

### Returns

`{ ok: true, request_id, data }` where `data` is one boolean, `used_in_hidden_record`:

- `true` — a record the user cannot open holds the value, and no record they can open does.
- `false` — nobody holds it, or a record the user can open does (the client's own search shows that one).

In the **Users** section the root account is left out, as in every search: its value answers `false`.

The answer never carries the record's id, project or label, nor how many records there are. That the value **exists** is the one thing an editor learns.

Envelope: **v2**. A refusal is `{ ok: false, request_id, error: { code, category, message, label_key, retryable } }` with the registry's HTTP status.

### Errors

| code | when |
| --- | --- |
| `perm.denied` | the caller cannot read the section or cannot write the component. |
| `perm.out_of_scope` | the record being edited is outside the caller's projects. |
| `request.invalid` | a record address that is not valid. |
| `request.invalid_data` | the component is not one the section stores. |
| `request.invalid_source` | the component is not a `component_input_text` with `unique`. |
| `request.invalid_options` | `options.value` is missing, empty or not one text. |

### Example request

```json
{
  "dd_api": "dd_component_input_text_api",
  "action": "check_hidden_duplicate",
  "source": {
    "tipo": "dd132",
    "section_tipo": "dd128",
    "section_id": 5
  },
  "options": {
    "value": "mgarcia"
  }
}
```

!!! note
    `dd132` is the `component_input_text` "Username" of the **Users** section `dd128`, and it sets `unique`. These are core `dd` tipos, so they are the same on every install.

### Example response

```json
{
  "ok": true,
  "request_id": "c0ffee41",
  "data": {
    "used_in_hidden_record": true
  }
}
```
