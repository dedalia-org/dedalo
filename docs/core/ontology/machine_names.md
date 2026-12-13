# Machine names in the ontology

> See also: [Ontology authoring](authoring.md) · [Overriding shared ontology nodes](local_ontology_overrides.md) · [Ontology tool](../../using/tools/using_ontology.md) · [Ontology parser tool](../../using/tools/using_ontology_parser.md) · [ontology (build layer)](ontology_write.md)

Every ontology node has a name. Most nodes are named by their **label**, the
translatable term an editor sees (*Name*, *Date of birth*). Some are named by a
**machine name**: a fixed, language-free identifier that the engine itself
reads, such as a model name (`section`, `component_input_text`) or a table name
(`matrix_list`). This page explains the two kinds of name, the three fields
that decide between them, and how to change a node from one to the other
without getting stuck.

This page is for **administrators and developers** who edit the ontology in the
Ontology area.

## The two kinds of name

| Kind | What names the node | Example (core `dd` TLD) |
| --- | --- | --- |
| **Label** | its term (`ontology5`), one value per language | `dd29`, a `component_input_text` labelled *Name* |
| **Machine name** | its machine name (`ontology43`), one value, never translated | `dd22`, the `matrix_table` named `matrix_list`; `dd9`, the model `component_input_text` |

A machine name is not a translation. Changing the interface language never
changes it, and the engine relies on it to find models, tables, fields and
diffusion targets.

Some nodes **must** use a machine name. They are the **name-class** nodes:
model definitions (the nodes under *Model names*, `dd2`), and nodes of the
models that name a database, table or field, a diffusion domain, or an RDF/OWL
term. Every other node may use either kind; most use a label. A node that uses
a machine name although its class does not require one is allowed, but the
[Ontology parser tool](../../using/tools/using_ontology_parser.md)'s **Refresh
status** lists it as a machine-name finding.

## The fields that decide it

Three fields of the node's record decide its name. They sit in the node's edit
form in the Ontology area:

| Field | Component | Model | Role |
| --- | --- | --- | --- |
| **Machine name** | `ontology43` | `component_input_text` | The machine name: one value, no surrounding spaces, no control characters. |
| **Use machine name** | `ontology44` | `component_radio_button` | *Yes*: the node is named by its machine name. *No*: by its label. |
| **Term** | `ontology5` | `component_input_text` | The translatable label. |

The node's **Model** (`ontology6`) and **Is model** (`ontology30`) fields matter
too: they decide whether the node is name-class, and so whether *Use machine
name* must be *Yes*.

A **complete** configuration is one of these:

- *Use machine name* is **Yes** and a machine name can be found: **Machine
  name** holds one valid value, or, failing that, **Term** has a Spanish
  (`lg-spa`) value, which is then used as the machine name; or
- *Use machine name* is **No**, **Machine name** is empty, and the node is not
  name-class.

## Changing a node from one kind to the other

Each field saves on its own, so a change from one kind of name to the other
always passes through a moment where the record is half done. Dédalo **saves
every step** and shows that the configuration is incomplete until the last
step lands. Nothing is lost, and a wrong configuration can always be reverted
the same way.

**From machine name to label:**

1. Set **Use machine name** to **No**. The save succeeds; the record is now
   incomplete (a machine name is filled but not used).
2. Empty **Machine name**. The configuration is complete.
3. Make sure **Term** holds the label you want, in every language you need.
4. Apply it to the ontology (see [Applying a completed configuration](#applying-a-completed-configuration)).

**From label to machine name:**

1. Fill **Machine name**. The record is incomplete (a name is filled but not
   used).
2. Set **Use machine name** to **Yes**. The configuration is complete.
3. Apply it to the ontology.

!!! warning "Fill the machine name before setting the flag to Yes"
    If you set *Use machine name* to *Yes* while **Machine name** is still
    empty, a Spanish (`lg-spa`) value of **Term** is taken as the machine name.
    The record then counts as complete, so no banner warns you, and applying it
    would publish that label as the node's machine name. Without a Spanish term
    the record is shown as incomplete until you fill the name.

!!! warning "Empty the machine name only after setting the flag to No"
    While *Use machine name* is *Yes*, emptying **Machine name** is refused
    ("…uses a machine name: fill the machine name before this change"). That
    one step is not allowed to be half done: the node could silently fall back
    to its Spanish label as a name. Set *Use machine name* to *No* first, then
    empty the name.

**A name-class node that should stop being one:** change its **Model** (or
**Is model**) first, then follow *From machine name to label*. Done in the
other order, the record is incomplete ("this model is named by a machine name")
until the model change lands.

## How an incomplete configuration is shown

While a record is incomplete, Dédalo says so wherever you work on it:

- **On save.** The save succeeds and shows a notice: *Saved. …: machine-name
  configuration incomplete — not applied to the ontology until complete.*
- **In the edit form.** A banner above the fields names each problem, one line
  per problem, with a link to each field involved. Those fields are outlined
  and carry a short hint. Right after the save that completes the
  configuration, the banner changes to *Configuration complete — update the
  ontology to apply it.*
- **In the ontology tree.** The node's term is marked and shows a warning icon;
  hovering it lists the problems. The mark follows your saves.
- **In the inspector.** An *Ontology* row says whether the configuration is
  incomplete, held, or complete but not yet applied.

The problems the banner can name:

| Problem | What to do |
| --- | --- |
| A machine name is filled but *Use machine name* is *No* | Set *Use machine name* to *Yes*, or empty the machine name. |
| *Use machine name* is *Yes* but there is no machine name | Fill the machine name (one value). |
| The model is named by a machine name | Set *Use machine name* to *Yes* and fill the machine name. |
| The model does not resolve to an ontology node | Choose an existing model in **Model**. |

Two more problems are never introduced by a save; a save that would introduce
them is refused: a machine name that is **not valid** (several values,
surrounding spaces, control characters), and, on a local override, a change to
*Use machine name* (see [Local overrides](#local-overrides)). *Valid* is judged
on the name the node will actually **get**, not only on the *Machine name*
field: on a node whose *Use machine name* is *Yes* and whose *Machine name* is
empty, the Spanish (`lg-spa`) **Term** is still read as the name, so a Spanish
Term with a trailing space is refused there too. A record restored
from its history, or written before these rules, can still carry them; the
banner then names them too.

## What the running application sees: held nodes

The running application does not read the records you edit; it reads their
projection in `dd_ontology` (see [How changes apply live](authoring.md#how-changes-apply-live)).
An incomplete record is never projected. Its node is **held**:

- a node that already had a runtime row **keeps its last good row**, so the
  application goes on working with the previous, complete configuration;
- a new node that was never complete gets **no row** until it is.

A held node is reported, not treated as an error:

- the [Ontology tool](../../using/tools/using_ontology.md) lists the held
  records of a run, each with a link to its record;
- the [Ontology parser tool](../../using/tools/using_ontology_parser.md)
  inspection lists the held nodes of each TLD, with a link to each record, as a
  warning beside the drift;
- a rebuild or an ontology update keeps the held node's last good row and names
  it in its message.

Exporting an ontology that holds a node is refused until the node is complete,
so an incomplete configuration never reaches another installation.

## Applying a completed configuration

A completed record is not applied by its save. Apply it as any other ontology
edit: run the [Ontology tool](../../using/tools/using_ontology.md) on the
record (**Process**), or rebuild its TLD with the
[Ontology parser tool](../../using/tools/using_ontology_parser.md). Until then
the inspector shows *Configuration complete but not yet applied to the
ontology*. The edit banner says so only right after the completing save; it is
not shown again when you reopen the record.

## Local overrides

A [local override](local_ontology_overrides.md) (a record of the
`localontology0` section, linked to the shared node through **Overwrite**,
`ontology42`) may give a shared node that uses a machine name its own
**Machine name**. It may **not**
change *Use machine name*: that stays the shared node's decision. Leave the
override's *Use machine name* empty.

!!! warning "An override's Spanish Term renames a machine-name node"
    While the override's own **Machine name** is empty, its Spanish (`lg-spa`)
    **Term** is not a label on a node that uses a machine name: it **is** the
    machine name, and it wins over the shared one. This is how an override
    written before machine names keeps renaming its node. To give the node a
    Spanish label without renaming it, fill the override's **Machine name**
    first (with the name the node should keep). A Spanish Term that is not a
    valid name (surrounding spaces, control characters) is refused while it
    would be the name.

Overrides are stricter than the shared records: an override save that would
leave the override incomplete is refused instead of being saved. A shared node
whose override is incomplete is held like any other node.

## Changes made by other doors

The staged, step-by-step behaviour belongs to **editing**: the edit form, the
CSV import and the MCP field writes. The doors that change ontology records on
their own (the ontology update's conversion, removing a related record, the
propagation of observed values) refuse a change that would leave a record
incomplete. They never refuse because of a problem the record already had.

## Related

- **[Ontology authoring](authoring.md)** — the node record, its fields, and how
  edits apply.
- **[Overriding shared ontology nodes](local_ontology_overrides.md)** — local
  overrides.
- **[Ontology tool](../../using/tools/using_ontology.md)** and
  **[Ontology parser tool](../../using/tools/using_ontology_parser.md)** — apply
  and inspect the ontology.
