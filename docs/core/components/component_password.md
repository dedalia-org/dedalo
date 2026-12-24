# component_password

## Overview

```json
{
    "could_be_translatable" : false,
    "is_literal": true,
    "is_related": false,
    "is_media": false,
    "modes": ["edit","list","tm","search"],
    "default_tools" : [
        "tool_propagate_component_data",
        "tool_time_machine"
    ],
    "render_views" :[
        {
            "view"    : "default | line",
            "mode"    : "edit"
        },
        {
            "view"    : "mini | print",
            "mode"    : "edit"
        },
        {
            "view"    : "default | text | mini",
            "mode"    : "list"
        }
    ],
    "data": "array of items",
    "sample_data": [
        {"id": 1, "lang": "lg-nolan", "value": "$argon2id$v=19$m=65536,t=3,p=1$..."}
    ],
    "value": "array of strings",
    "sample_value": ["****************"]
}
```

!!! note "Stored values are served masked"
    `component_password` is a write-only credential field. Its descriptor
    declares `secretValue: true`, and `resolveComponentValue`
    (`src/core/resolve/component_data.ts`) — the resolver every display door
    reads through (section read and `get_data`, the save response, the Time
    Machine history, portal list values, datalists) — serves each non-empty
    stored value as the constant mask `****************`, keeping the item's
    `id`. An empty value stays empty, so "no password" remains visible.

## Definition

`component_password` is a literal-direct component that stores a single user
credential securely. Descriptor-wise it is unremarkable —
`src/core/components/component_password/descriptor.ts` stores its data in the
same `string` matrix column as [component_input_text](component_input_text.md),
read/written by the same generic engines. What makes it security-critical is
three behaviours layered on top of that plain string storage:

1. **One-way hashing on write.** Plaintext entered by the user is hashed with
   Argon2id before it ever reaches the matrix write. The stored value is
   non-reversible.
2. **Never served raw.** The component never emits its real stored value:
   the API datum, grid/list views, the raw read and every export substitute a
   constant mask (`****************`) for the hash, and diffusion refuses it
   outright — an element that maps a password field does not compile, and the
   publication value doors throw on the model
   (`src/diffusion/resolve/secret_value_refusal.ts`). It is never a search
   operand either: the live search has no builder for it, and the Time
   Machine Value filter and Value sort treat a password row (or a deleted user
   record that contains one) as empty instead of comparing its stored bytes
   (`src/core/resolve/tm_filter.ts`).
3. **Verification, not equality.** Because Argon2id incorporates a random salt, two
   hashes of the same password differ. Comparison must go through a
   constant-time verify call, never a string equality check.

!!! note "Where each behaviour lives"
    Hashing on write (1) is a single chokepoint: `src/core/section/record/save_component.ts`
    detects `model === 'component_password'` and routes the change through
    `hashPasswordChanges` (`src/core/security/password_hash.ts`), which first
    refuses a plaintext that breaks the password policy and then hashes it —
    every write door (client API, MCP tools, the agent change-plan, CSV import)
    funnels through `save_component.ts`. Masking on read (2) is the descriptor
    facet `secretValue` applied by `resolveComponentValue`
    (`src/core/resolve/component_data.ts`). Verification (3) is implemented in
    the **auth flow** (`src/core/security/auth.ts`) through the one bounded
    verify, `verifyStoredPassword` (`src/core/security/password_hash.ts`).

!!! warning "The hash parameters are the server's"
    A stored Argon2 hash declares its own cost (`m=`, `t=`, `p=`), and every
    later verify of it pays that cost — including an anonymous login attempt.
    So the engine owns the parameters (m=65536, t=3, p=1,
    `src/core/security/argon2_params.ts`):

    - a write that carries an Argon2 hash at any other parameters is refused
      with `validation.password_policy` (`details.rule` = `hash_parameters`);
      a Time Machine restore of such an image is refused with
      `tool.snapshot_credential_unrestorable`;
    - a hash at the engine's own parameters is stored only by the CSV import (and
      put back by a Time Machine restore); any other save refuses it
      (`details.rule` = `prehashed`);
    - no verify runs against a stored hash above a fixed ceiling (128 MiB,
      8 passes, 4 lanes) or one the engine cannot parse: the login answers it
      as a wrong password and counts it against the throttle;
    - a stored hash inside the ceiling but not at the engine's parameters (a
      `t=4` hash from an earlier Dédalo version, an older runtime's `t=2`) is
      rewritten at the account's next successful login.

**Why it exists.** Dédalo needs to authenticate users without ever holding a
recoverable copy of their password. This component is the credential field:
hashing on write, masking on read and verification on login are implemented;
the legacy-hash upgrade path is a one-time migration (see [Notes](#notes)).

**When to use it.** Only for actual secret credentials that must be verified but
never displayed — most prominently the user account password field
[dd133](https://dedalo.dev/ontology/dd133) inside the
users section. In a cultural-heritage install this is the back-office account
password for catalogers, archivists or external contributors logging into the
repository.

**When not to use it.** Never for data you need to read back. It is not a generic
"hidden" or "obfuscated" text field — once saved, the plaintext is gone forever.
For ordinary text use [component_input_text](component_input_text.md); for an API
token or external identifier you need to retrieve, use a normal literal component,
not this one.

## Data model

**Data:** `array of items` (`lg-nolan` for the canonical non-translatable
instance — see below).

**Value:** `array` of `strings`, or `null`. Each string (an item's `value`) is a stored *credential*
(an Argon2id hash for current data, or a legacy AES blob for not-yet-upgraded data).

**Storage:** Like every string component, the persisted unit is an array of items
`{id, lang, value}` in the matrix `string` column, under the component's `tipo`. Its descriptor declares
`classSupportsTranslation: true` — the same class-level capability as
[component_input_text](component_input_text.md) — so translatability is driven by
the ontology node, not hard-coded by the model. The canonical instance
([dd133](https://dedalo.dev/ontology/dd133), the user account password) is
deployed with `translatable: false`, so its language is always `lg-nolan` and
there are no per-lang rows.

Stored shape (current Argon2id hash):

```json
{
    "dd133" : [
        {"id": 1, "lang": "lg-nolan", "value": "$argon2id$v=19$m=65536,t=3,p=1$c29tZXNhbHQ$RdescudvJCsgt3ub+b+dWRWJTmaaJObG"}
    ]
}
```

Legacy reversible AES blob (base64), still readable during the migration window but
**not** transparently upgraded on login (see [Notes](#notes)):

```json
{
    "dd133" : [
        {"id": 1, "lang": "lg-nolan", "value": "SzlpYmp6TXg5VEN4RDVRZnVPMU9yVStjZWJmYVV1M003aDM3bVAremVxcz0="}
    ]
}
```

!!! note "What the client/API actually receives"
    On read, the datum `data` item keeps the real entry `id` but its value is
    the mask: `{ "id": 7, "value": "****************" }`. The mask can never be
    saved back as a credential — it breaks the password policy and is refused.

## Ontology instantiation

Define a `component_password` as an ontology node like any other literal component.
The minimal node JSON:

```json
{
    "tipo"         : "dd133",
    "model"        : "component_password",
    "parent"       : "dd129",
    "lg-eng"       : "Password",
    "lg-spa"       : "Contraseña"
}
```

- `model` must be `component_password`; the model is resolved from the tipo by
  `getModelByTipo()` (`src/core/ontology/resolver.ts`).
- `translatable` is honoured like any class-translatable component. The
  canonical `dd133` node ships `translatable: false`, so it is `lg-nolan` and
  has no `tool_lang`; a node could in principle be declared translatable, but
  that is not the deployed shape and is not a sensible one for a credential.
- Wire it into a section by giving it a `parent`/`section_tipo` that resolves to the
  owning section (for the canonical case, the users section
  `dd128`). `section_tipo` is mandatory on `get_instance`
  (auto-resolution was removed; empty returns `null`).

A realistic `properties` block for this component is typically empty — the sample
context ships `"properties": {}`:

```json
{
    "properties" : {},
    "css"        : null
}
```

There is no per-component object to construct. The auth flow reads the
stored hash directly with a parameterized SQL query against `matrix_users` and
verifies it through `verifyStoredPassword`
(`src/core/security/password_hash.ts`):

```ts
// src/core/security/auth.ts (findUserByUsername, abridged)
const rows = await sql.unsafe(
    `SELECT section_id, string FROM matrix_users
     WHERE section_tipo = $1 AND string->$2 @> $3::text::jsonb LIMIT 1`,
    [USERS_SECTION_TIPO, USERNAME_COMPONENT, JSON.stringify([{ value: username }])],
);
const passwordHash = rows[0]?.string?.[PASSWORD_COMPONENT]?.[0]?.value ?? null;
// ...
const check = await verifyStoredPassword(password, passwordHash); // { outcome: 'match' | 'mismatch' | 'malformed' }
```

`USERS_SECTION_TIPO` resolves to `dd128` and `PASSWORD_COMPONENT` to `dd133` —
the users section and its password field.

## Properties & options

`component_password` reads **no component-specific ontology properties**. The sample
context ships an empty `properties` object, and nothing in its behaviour reads it.
Standard generic framing properties (e.g. `css`, `request_config`) still apply
through the common datum `context`, but there are no password-only options to
configure.

!!! note "The password policy is engine-wide, enforced on the server, and not ontology-driven"
    One policy applies to every door that sets a password: at least 8 and at most
    64 characters (counted in code points), at least one lowercase letter, one
    uppercase letter and one digit (Unicode-aware), no `&`, no common words such as
    `password`/`contraseña`, and no run of 4 consecutive letters or digits
    (`abcd`, `1234`). The rules and their evaluator are ONE pure module,
    `client/dedalo/core/component_password/js/password_policy.js`, run by the
    browser (the live checklist) and by the server
    (`src/core/security/password_policy.ts` re-exports it). The write engine
    refuses a new plaintext that breaks a rule with `validation.password_policy`
    (`details.rule` = the first broken rule) before hashing; the password
    recovery flow and the installer's root step apply the same rules. A replayed
    Argon2id hash at the engine's own parameters (import round-trip) is not
    judged; a hash at any other parameters is refused (see above). It is not an ontology
    property: there is no per-node policy.

There are no deprecated component properties.

## Render views & modes

Modes (the same four standard component modes): `edit`, `list`, `tm`, `search`.
In the JS model both `list`, `tm` and `search` resolve to the list renderer, so all
non-edit modes render the masked read-only output.

| view | mode | renderer | output |
| --- | --- | --- | --- |
| `default` | edit | `view_default_edit_password` | the password editor (see below) |
| `line` | edit | `view_default_edit_password` (no label node) | same editor, compact wrapper |
| `print` | edit | `view_default_edit_password` (forces `permissions=1`) | read-only masked `content_value` |
| `mini` | edit / list | `view_mini_password` | masked mini wrapper |
| `default` | list | `view_default_list_password` | masked list wrapper |
| `text` | list | `view_text_list_password` | masked `<span>` text node |

!!! note "Edit: the password editor"
    The field is always **empty** (a stored hash is never a value to edit); an
    idle status line says whether a password is set. Typing shows the policy
    checklist, each rule painted pending / met / broken as you type, plus a
    confirm field and a "both passwords match" row. **Save** is enabled only
    when every rule passes and both fields match; Save or Enter commits through
    `save_password()` (`component_password.js`), never on blur. The status line
    then reads *Password saved*, or the reason it was not saved (a server
    `validation.password_policy` refusal renders there, not as a toast).
    Escape or Cancel discards the draft. A draft arms the page's unsaved-work
    guard (a tab close asks) without becoming `changed_data`, so the
    navigation auto-save sweep never commits an unconfirmed password. The
    editor does not offer removing a password.

The CSS (`component_password.less`) styles the editor (`.password_editor`:
field + toggle, confirm, `.password_rules` checklist keyed on `data-state`,
actions, `.password_status`); `view_line` is `display: block`.

## Import / export model

**Export.** A `component_password` column is not offered for export
(`section_elements_context.ts` skips the model), and a value that reaches the
export grid through the shared emission is the mask, never the hash:

```json
{ "label": "Password", "value": "****************" }
```

**Import.** Import runs through the generic write path: `conformImportData()`
(`src/core/tools/import_data.ts`, `component_password` is a
`VALUE_PROPERTY_MODELS` member) wraps a bare cell into a `{value}` item, and
the save itself goes through `saveComponentData()`
(`src/core/tools/import_execute.ts` -> `src/core/section/record/save_component.ts`)
— the same hashing gate described above. A plaintext string cell is hashed with
Argon2id before it lands in the matrix; a cell that is already an Argon2id hash
at the engine's own parameters passes through the CSV import verbatim and is never
double-hashed (a hash at any other parameters is refused, row by row). The CSV
import is the only door that accepts one: any other save refuses it. Such a
cell comes from outside — credentials carried over from another installation —
never from a Dédalo export: every export door masks the password:

```json
{
    "lg-nolan" : ["$argon2id$v=19$m=65536,t=3,p=1$c29tZXNhbHQ$RdescudvJCsgt3ub+b+dWRWJTmaaJObG"]
}
```

!!! warning "Legacy AES cells are re-hashed, not preserved"
    The hashing gate (`hashPasswordForStorage`, `src/core/security/password_hash.ts`)
    only recognises an Argon2id hash as "already stored"; it has no separate
    legacy-ciphertext check wired into that decision. Importing a cell that
    holds a legacy AES-encrypted value (not an `$argon2…` string) is treated
    as plaintext and gets Argon2id-hashed — turning the ciphertext itself into
    a new hash, which silently invalidates that credential rather than
    preserving it. Do not round-trip legacy password columns through import.

See [importing data](../../using/importing_data.md) and [exporting data](../../using/exporting_data.md)
for the general model.

## Notes

**Hashing & verification API.**

- `hashPasswordForStorage(value)` (`src/core/security/password_hash.ts`) — the
  per-value rule: empty/null passes through untouched (the caller means "no
  change"); an `$argon2…` value is stored verbatim ONLY when it is an
  Argon2id hash at the server's parameters (v=19, m=65536, t=3, p=1 —
  `isPolicyArgon2Hash`, `src/core/security/argon2_params.ts`); any other
  `$argon2…` value is refused with `validation.password_policy`
  (`details.rule` = `hash_parameters`) and is never hashed as a plaintext;
  anything else is treated as plaintext and hashed with
  `Bun.password.hash(value, ARGON2_OPTIONS)`. The per-password random salt is
  embedded in the hash string, so there is no separate global salt.
- `hashPasswordChanges(changes, allowPrehashed)` — applies the same rule across a
  save's changed-data entries (array or bare-string item shapes); this is what
  a save calls for `model === 'component_password'`. `allowPrehashed` is true for the
  CSV import only: otherwise a policy hash is refused too (`details.rule` = `prehashed`).
- `isArgon2Hash(value)` — recognises any `$argon2…` PHC string.
- `isLegacyEncryptedPassword(value)` — recognises the stored form of a legacy v6
  password (reversible AES) by its exact format: canonical base64 whose decoded
  bytes are canonical base64 again, of a whole number of 16-byte blocks. Any other
  string that is no hash is **not** recognised, because a plaintext would pass a
  looser test. Its reader is the Time Machine restore, which puts such a value back
  as it was stored (`gateReplayedValue`,
  `src/core/section/record/write_value_gates.ts`). A normal save never asks it — see
  the warning above about legacy cells being re-hashed on import.
- `verifyStoredPassword(password, stored)` — the one verification of a stored value.
  It answers `match`, `mismatch` or `malformed`; a stored hash that declares a cost
  above the server's ceiling is `malformed` at once and is never run.

**Lazy migration on login is not implemented; login is refused instead.** A
legacy (pre-Argon2) password hash cannot be transparently upgraded on login
today. The auth flow checks whether the stored hash starts with `$argon2`; if
it does not, it logs a server-side error and refuses the login (the same
ambiguous client-facing message as any other failure) rather than attempting a
rehash. There is no `root`-user special case, because there is no upgrade path
for it to be excluded from.

The actual remediation is a one-time bulk migration, not a per-login rehash:
`scripts/migrate_v6_passwords.ts` (backed by `src/core/security/legacy_password.ts`)
decrypts the reversible legacy ciphertext, immediately re-hashes it with
Argon2id, and writes the hash back — the recovered plaintext is never logged,
returned, or persisted. It is meant to be run once against the database before
opening it to logins, not invoked automatically by the auth flow.

**Save through the section.** Like all components, `component_password` never
touches the DB directly; it goes through the same generic
`src/core/section/record/save_component.ts` as any other string component,
with the hashing gate described above applied first. The client sends no save
from a search or Time Machine view.

**Default tools.** The shipped context exposes `tool_propagate_component_data` and
`tool_time_machine`. The canonical `dd133` instance has no `tool_lang` (it is
non-translatable).

**Gotchas.**

- Never compare stored values with `===`; always go through `verifyStoredPassword()`
  (`src/core/security/password_hash.ts`), never a direct `Bun.password.verify()`: it
  is what bounds the cost of a stored hash.
- The value a reader receives is always the mask (or empty). Do not build
  client behaviour on it beyond "a password is set".
- A value that starts with `$argon2` is never treated as a plaintext: it is
  stored only when the CSV import brings a policy Argon2id hash, and refused otherwise
  (`validation.password_policy`, `hash_parameters` or `prehashed`). So a password typed as
  `$argon2…` cannot be set — it is refused, never stored unhashed.

**Related components.** [component_input_text](component_input_text.md) (same
`string` column, but readable and translatable), [component_iri](component_iri.md)
and `component_security_access`. See the typology overview in
[index](index.md).
