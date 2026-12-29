# How configuration works

> How Dédalo v7 loads its configuration, where every value lives, and how you change it.
> Coming from v6? Start with **[What changed in v7](../../whats_changed_v7.md)**, then **[§9 Migrating a v6 install](#9-migrating-a-v6-install)**.
> Every setting is listed in the **[settings reference](config.md)**.

---

## 1. In one minute

- There is **one config file**: **`../private/.env`**, one level above the install,
  outside the web root.
- There is **one source of truth for defaults**: the engine itself
  (`src/config/config.ts`). A key you do not set takes its built-in default.
- **`install/sample.env`** in the code tree documents every key with its default.
  Copy the lines you want; do not copy the whole file. (`../private/sample.env` is
  the installer's copy of it, as it was at install time.)
- You change a setting by editing `../private/.env` and **restarting the server**.

```
Want to change a setting?  →  edit ../private/.env  →  restart.   That's it.
```

There is nothing to edit inside the web root.

---

## 2. Where everything lives

```mermaid
flowchart TB
    subgraph WEB["🌐 the install (served)"]
        ENGINE["src/config/config.ts<br/>(the engine's defaults — never edit)"]
    end
    subgraph PRIV["🔒 ../private/  (NOT web-served, chmod 600)"]
        ENV[".env<br/>(YOUR settings + secrets)"]
        SAMPLE["sample.env<br/>(every key, documented)"]
        STATE["ts_state.json<br/>(runtime state — the app writes this)"]
        SESS["dedalo_ts_sessions.sqlite"]
    end
    ENV --> ENGINE
    STATE --> ENGINE
```

| File | Who writes it | What it is |
|---|---|---|
| `../private/.env` | the installer at install time (`sh install.sh`), then **you** | every setting and secret for this install |
| `../private/sample.env` | the installer (a copy of `install/sample.env`) | the documented catalogue of every key **at install time**; a reference, not read by the engine. A code update does not refresh it: the current catalogue is `install/sample.env` in the code tree |
| `../private/ts_state.json` | **the app** | runtime state — maintenance mode, install status, area overrides. Not config; do not hand-edit |

!!! warning "`.env` is append-only"
    Add lines, change values — but do not delete or reorder other people's. A key
    you remove silently falls back to the engine default. Retired keys are left in
    place rather than deleted.

---

## 3. How a config value is calculated

```
process environment   →   ../private/.env   →   the engine's built-in default
```

Highest wins. The real environment beats the file, so a systemd unit or a one-off
`DEDALO_DEV_MODE=true bun run dev` overrides `.env` without editing it.

One key skips the file altogether: **`DEDALO_SUPERVISED`** is read from the process
environment only. It says "a supervisor will restart this process", which is true
of a launch method, not of an installation — and `.env` is read by every launch
method, including the unsupervised `bun run start`. So the systemd unit, the
compose stack or the supervised `bun run` script declares it, and a value in
`.env` is ignored (see [updating the code](../updates/updating_code.md)).

For a number of keys the engine also accepts the **v6 spelling** as a
fallback, so a migrated `.env` works unchanged (`DEDALO_ENTITY` for `ENTITY`,
`DEDALO_DATABASE_CONN` for `DB_NAME`, …). The v7 name wins when both are set.
The full list is in [what changed](../../whats_changed_v7.md#renamed-but-the-v6-spelling-still-works).

There is **no** per-host `.env.<host>` and **no** catalog/scope machinery. One
file, one precedence chain.

### The file format

```bash
# a comment
ENTITY=my_museum
DB_HOST=localhost
DEDALO_APPLICATION_LANGS={"lg-eng":"English","lg-spa":"Castellano"}
ACTIVE_ONTOLOGY_TLDS=dd,rsc,ontology,ontologytype,hierarchy,lg,oh
```

- one `KEY=value` per line; the first `=` splits it
- `#` starts a comment **only at the beginning of a line**. A `#` glued to the
  value (`a#b`, a URL fragment) is part of it; a `#` after whitespace on a value
  line is **refused at boot**, because the readers of this file disagree on whether
  it starts a comment — wrap such a value in single quotes
- no interpolation, no multi-line values, no `export`
- lists and maps are **JSON**; simple lists also accept a comma list
- booleans are exactly `true` / `false`, lower-case — any other spelling refuses the boot

---

## 4. How to change a setting

1. Find it in the [settings reference](config.md) or `install/sample.env`.
2. Add or edit the line in `../private/.env`.
3. Restart the server.
4. Check it took: **maintenance → check config**, which shows the live values.

---

## 5. Required settings

A configured install **must** have these, or the server refuses to boot (loudly,
naming the key — it will not limp along half-configured):

`ENTITY`, `DB_NAME`, `DB_HOST`, `DB_USER`, and the language block
(`DEDALO_APPLICATION_LANGS`, `DEDALO_APPLICATION_LANGS_DEFAULT`,
`DEDALO_DATA_LANG_DEFAULT`, `DEDALO_PROJECTS_DEFAULT_LANGS`).

A **fresh, unconfigured** machine is different: with none of the four first keys
set, the server refuses to start as *not installed* (exit 78) and tells you to run
the installer — see [the installer reference](../../install/installer_reference.md#a-server-that-is-not-installed-refuses-to-start).

---

## 6. Secrets

Secrets are ordinary keys in the same file — `DB_PASSWORD`,
`DEDALO_DIFFUSION_DB_PASSWORD`, `ANTHROPIC_API_KEY`.
What protects them is **where the file is**: `../private/` is outside the web root
and the `.env` is written `0600`.

- never move a secret into the served tree, and never commit one
- the installer generates the secrets it needs
- rotating one = edit the line, restart

---

## 7. Retired keys

A key that has been **renamed** is retired, not aliased: ignoring the old spelling
would silently fall back to a default, which for `DEDALO_PREFIX_TIPOS` means the core
ontologies alone. So the code update and the boot **rename** it themselves: they
append the new key with the old line's value to `../private/.env` and keep the old
line. The boot refuses only where it cannot write that line: the key is set in the
process environment, or `.env` is not writable. The list of retired keys and their
replacements is in [Upgrading › Retired configuration keys](../../install/upgrading.md#retired-configuration-keys).

---

## 8. What the installer writes

The installer (`sh install.sh`, or `bun run dedalo:install` in a checkout) writes `../private/.env`
for you (DB connection, entity, languages, the update servers — `ONTOLOGY_SERVERS`
and `CODE_SERVERS`, the official Dédalo master unless you chose the air-gapped
option — the active ontologies — `ACTIVE_ONTOLOGY_TLDS`, the core plus the domain
ontologies you chose and the ontologies they declare — diffusion) and then seals
the install. After that, you edit the `.env` by hand as above.

See [Installing Dédalo](../../install/index.md).

---

## 9. Migrating a v6 install

v6 kept its settings in ~200 `define()` statements spread across `config/`. v7
reads one `.env`. There is a tool for exactly this:

```bash
bun run dedalo:migrate-config --config-dir=/path/to/dedalo_v6/config
```

It is **dry-run by default**: it reads your v6 config, prints exactly what it
would write, what it drops and why, and what it cannot migrate — and it writes
nothing until you pass `--execute`. It never rewrites your existing `.env`; it
merges into it and backs the old one up.

**Full walkthrough: [Migrating a v6 install to v7](../../install/migrating_from_v6.md) — Phase C.**
**What moved and what is gone: [What changed in v7](../../whats_changed_v7.md).**

---

## 10. Troubleshooting

| Symptom | Fix |
|---|---|
| A change didn't take effect | **Restart the server.** Config is read once, at boot. |
| The server refuses to boot naming a key | Read the message — it names the key and the fix. A retired key needs renaming (§7); a required key needs setting (§5). |
| "Config key X is RETIRED" | Rename that line to the new key the error names. |
| A value reads as empty when you meant "none" | Leave the key **out**. An empty value is not "unset" — it pins an empty string over the engine's default. |
| A JSON value looks broken | It must be **one line**, and valid JSON. Write it bare (`KEY=["a","b"]`) — unless it contains a space followed by `#`: then wrap the whole value in single quotes (`KEY='[{"label":"Model #2"}]'`); one matching pair of quotes is removed when the file is read. |
| "`.env line N (KEY): a '#' after the value is not a comment here`" | A `#` after whitespace on a value line is refused, because the readers of this file disagree on whether it starts a comment. Move the comment to its own line, or — if the `#` belongs to the value — wrap the value in single quotes. A line with no value and a trailing comment (`KEY= # note`) is refused the same way: delete the comment or the line. |
| "Config key X must be exactly true or false" | A true/false setting accepts only `true` or `false`, lower-case. `TRUE`, `1`, `yes` or `on` are refused at boot instead of being silently read as false. |
| Media renders blank | The web server and Dédalo almost certainly use two different directories. Compare the web server's media path with `MEDIA_PATH` (unset, it is `media` beside the private directory). |
| It works under systemd but not by hand (or vice-versa) | The real environment beats `.env` (§3). Something is setting the key in one launch path and not the other. |
| Which value is actually live? | **maintenance → check config**. |

---

## 11. Denying and hiding areas

Areas are the top-level parts of the ontology (Thesaurus, Resources, Tools, …).
Denying one removes it from the menu and puts it out of reach — **for every user,
root included** — because the check happens before the security layer.

In v7 this is two `.env` keys, both JSON arrays of tipos:

```bash
AREAS_DENY=["dd137","rsc1","hierarchy20"]
MENU_SKIP_TIPOS=["dd349","dd355","numisdata1","tch188"]
```

- `AREAS_DENY` — areas removed from the menu and the profile permissions, each
  with everything under it. There is no allow-list: denial is absolute. The root,
  administration and maintenance areas can never be denied.
- `MENU_SKIP_TIPOS` — areas that stay reachable but are hidden from the menu.

!!! tip "You can also change these at runtime"
    The **maintenance area** persists an override to `../private/ts_state.json`,
    which the menu and the security datalist consult live — no restart, no `.env`
    edit. An override set back to null falls through to the `.env` value.

### What an area denial means

Areas refer to different parts of the ontology. Every area has a specific, unique `tipo` (typology of indirect programming object). When an area is denied, it is removed from the menu and from the profile permissions tree for every user — not even the root user sees it — and so is everything under it, at any depth: its child areas and the sections they hold. The root, administration and maintenance areas are never hidden: denying them would remove the page where the list is changed. Dédalo keeps some private areas in the ontology as internal lists of values, such as the Yes/No list, which must not be edited; those are denied by default.

!!! warning "Denial hides; it is not access control"
    A denied area is hidden from the menu and from the profile permissions tree. It
    stays in the ontology, and a grant a profile already holds on it stays in force:
    a direct link still opens it for a user holding that grant. Withhold access with
    the profile's permissions — revoke the grant *before* denying the area, since a
    denied area no longer appears in the permissions tree where the grant is changed.
    Some private lists (the Yes/No list, for instance) are denied by default and must
    stay that way.

---

## Appendix — boot order

```mermaid
flowchart LR
    P0["read ../private/.env"] --> P1["overlay the process environment"] --> P2["refuse retired keys"] --> P3["build the frozen config"] --> P4["require the boot-critical keys"] --> P5["serve"]
```

The config is built **once**, at import, and frozen. Nothing re-reads it at
request time — which is why a change needs a restart.
