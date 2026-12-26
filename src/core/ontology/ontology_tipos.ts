/**
 * Named ontology/hierarchy tipo constants — a single source of truth shared by
 * the parser, write drivers, provisioning and the tree.
 *
 * These are verbatim ports of the PHP `DEDALO_*` defines (config + core/base).
 * They are the component tipos the parser reads off a matrix_ontology record to
 * build a dd_ontology row, plus the structural tipos (relation types, the si/no
 * section, the section model) the pipeline writes. Keeping them here — not
 * inline strings scattered across modules — means a tipo change is a one-line
 * edit and every consumer stays in lockstep.
 */

// --- Ontology definition components (read off a matrix_ontology record) ---
/** ontology3 — properties.publication flag (DEDALO_ONTOLOGY_PUBLICATION_TIPO). */
import { NO_LANG } from '../../config/data_langs.ts';
import { HIERARCHY_TLD_LETTERS_SOURCE } from './tld.ts';

export const ONTOLOGY_PUBLICATION = 'ontology3';
/** ontology4 — is_descriptor flag (DEDALO_ONTOLOGY_IS_DESCRIPTOR_TIPO). */
export const ONTOLOGY_IS_DESCRIPTOR = 'ontology4';
/** ontology5 — term (multilingual node label) (DEDALO_ONTOLOGY_TERM_TIPO). */
export const ONTOLOGY_TERM = 'ontology5';
/** ontology6 — model locator (DEDALO_ONTOLOGY_MODEL_TIPO). */
export const ONTOLOGY_MODEL = 'ontology6';
/** ontology7 — TLD (DEDALO_ONTOLOGY_TLD_TIPO). */
export const ONTOLOGY_TLD = 'ontology7';
/** ontology8 — translatable flag (DEDALO_ONTOLOGY_TRANSLATABLE_TIPO). */
export const ONTOLOGY_TRANSLATABLE = 'ontology8';
/** ontology10 — connected-to (relations) (DEDALO_ONTOLOGY_CONNECTED_TO_TIPO). */
export const ONTOLOGY_CONNECTED_TO = 'ontology10';
/** ontology42 — overwrite: a localontology0 record's link to the node it overrides. */
export const ONTOLOGY_OVERWRITE = 'ontology42';
/** ontology15 — parent locator (DEDALO_ONTOLOGY_PARENT_TIPO). */
export const ONTOLOGY_PARENT = 'ontology15';
/** ontology16 — properties.css. */
export const ONTOLOGY_CSS = 'ontology16';
/** ontology17 — properties.source (RQO / request_config). */
export const ONTOLOGY_SOURCE = 'ontology17';
/** ontology18 — properties (general JSON blob). */
export const ONTOLOGY_PROPERTIES = 'ontology18';
/** ontology19 — propiedades (v5 legacy JSON text, DEPRECATED). */
export const ONTOLOGY_PROPIEDADES_V5 = 'ontology19';
/** ontology30 — is_model flag, canonical-only (DEDALO_ONTOLOGY_IS_MODEL_TIPO). */
export const ONTOLOGY_IS_MODEL = 'ontology30';
/** ontology41 — order number (DEDALO_ONTOLOGY_ORDER_TIPO). */
export const ONTOLOGY_ORDER = 'ontology41';
/**
 * ontology43 — machine name: the node's language-free name (component_input_text,
 * not translatable, stored lg-nolan). Projected into dd_ontology.machine_name
 * (ontology/machine_name.ts). Master-defined 2026-11-03; absent from an ontology
 * release older than that, which the parser's legacy rungs cover.
 */
export const ONTOLOGY_MACHINE_NAME = 'ontology43';
/**
 * ontology44 — use machine name: dd64 yes/no flag saying whether the node is
 * identified by its machine name (yes) or by its translatable label (no).
 * Canonical-only. Projected into dd_ontology.use_machine_name.
 */
export const ONTOLOGY_USE_MACHINE_NAME = 'ontology44';

// --- Ontology registry structure ---
/** ontology35 — the ontology main section (a virtual section of hierarchy1). */
export const ONTOLOGY_MAIN_SECTION = 'ontology35';
/** ontology14 — the ontology children relation tipo (ontology::$children_tipo). */
export const ONTOLOGY_CHILDREN = 'ontology14';
/** ontology40 — the ontology-typologies grouper instances node. */
export const ONTOLOGY_TYPE_GROUP = 'ontology40';
/** The grouper TLD namespace for ontology typologies. */
export const ONTOLOGY_TYPE_TLD = 'ontologytype';

// --- Hierarchy registry components (read off a hierarchy1 / matrix_hierarchy_main record) ---
/** hierarchy1 — the hierarchy main (thesaurus definitions) section. */
export const HIERARCHY_MAIN_SECTION = 'hierarchy1';
/** hierarchy4 — active flag (locator into dd64) (DEDALO_HIERARCHY_ACTIVE_TIPO). */
export const HIERARCHY_ACTIVE = 'hierarchy4';
/** hierarchy5 — name/term (DEDALO_HIERARCHY_TERM_TIPO). */
export const HIERARCHY_TERM = 'hierarchy5';
/** hierarchy6 — TLD (DEDALO_HIERARCHY_TLD2_TIPO). */
export const HIERARCHY_TLD = 'hierarchy6';
/**
 * THE SQL side of the one hierarchy6 normaliser (tld.ts hierarchyTld, RCZ-157), the
 * same grammar stated exactly: ASCII spaces trimmed, ASCII letters only (TLD_PATTERN's
 * length), then folded ASCII-only; NULL otherwise. `textExpr` is any SQL text expression.
 */
function hierarchyTldSqlOf(textExpr: string): string {
	return `(CASE WHEN ${textExpr} ~ '${SQL_LETTERS}' THEN translate(btrim(${textExpr}, ' '), '${UPPER}', '${LOWER}') END)`;
}

/** tld.ts's letter check (derived from TLD_PATTERN) with the ASCII-space padding admitted. */
const SQL_LETTERS = `^ *${HIERARCHY_TLD_LETTERS_SOURCE.slice(1, -1)} *$`;
/**
 * The fold is a fixed ASCII TRANSLATE, never `lower()`: lower() folds by the cluster's
 * locale (or the operand's collation — Turkish folds 'I' to 'ı'), JS toLowerCase on
 * [A-Za-z] does not. The letters are already checked ASCII, so this is exact everywhere.
 */
const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const LOWER = 'abcdefghijklmnopqrstuvwxyz';

/** A row's stored hierarchy6 TLD read by the one grammar (NULL when it is no TLD). */
export const HIERARCHY_TLD_SQL = hierarchyTldSqlOf(`(string->'${HIERARCHY_TLD}'->0->>'value')`);

/**
 * `<the row's stored TLD> = <the comparand>`, BOTH read by the one grammar: a judge
 * never depends on its caller having normalised the TLD it binds (' Es ' finds `es`;
 * no TLD matches nothing). The ONLY way a judge compares hierarchy6 — census:
 * test/unit/hierarchy_tld_reader_census_tripwire.test.ts.
 */
export function hierarchyTldEqualsSql(param: string): string {
	return `${HIERARCHY_TLD_SQL} = ${hierarchyTldSqlOf(`(${param})::text`)}`;
}
/** hierarchy8 — lang (DEDALO_HIERARCHY_LANG_TIPO). */
export const HIERARCHY_LANG = 'hierarchy8';
/** hierarchy9 — typology (locator into hierarchy13) (DEDALO_HIERARCHY_TYPOLOGY_TIPO). */
export const HIERARCHY_TYPOLOGY = 'hierarchy9';
/** hierarchy13 — the hierarchy typologies section (DEDALO_HIERARCHY_TYPES_SECTION_TIPO). */
export const HIERARCHY_TYPES_SECTION = 'hierarchy13';
/** hierarchy16 — typology name (DEDALO_HIERARCHY_TYPES_NAME_TIPO). */
export const HIERARCHY_TYPES_NAME = 'hierarchy16';
/** hierarchy45 — General Term root portal (DEDALO_HIERARCHY_CHILDREN_TIPO). */
export const HIERARCHY_GENERAL_TERM = 'hierarchy45';
/** hierarchy48 — main order number (DEDALO_HIERARCHY_ORDER_TIPO). */
export const HIERARCHY_ORDER = 'hierarchy48';
/** hierarchy53 — target section tipo `<tld>1` (DEDALO_HIERARCHY_TARGET_SECTION_TIPO). */
export const HIERARCHY_TARGET_SECTION = 'hierarchy53';
/** hierarchy54 — projects filter (DEDALO_HIERARCHY_FILTER_TIPO). */
export const HIERARCHY_FILTER = 'hierarchy54';
/** hierarchy56 — hierarchy-typologies grouper (descriptor). */
export const HIERARCHY_TYPE_GROUP = 'hierarchy56';
/** hierarchy57 — hierarchy-model-typologies grouper. */
export const HIERARCHY_MODEL_TYPE_GROUP = 'hierarchy57';
/** hierarchy58 — target section MODEL tipo `<tld>2` (DEDALO_HIERARCHY_TARGET_SECTION_MODEL_TIPO). */
export const HIERARCHY_TARGET_SECTION_MODEL = 'hierarchy58';
/** hierarchy59 — General Term Model root portal (DEDALO_HIERARCHY_CHILDREN_MODEL_TIPO). */
export const HIERARCHY_GENERAL_TERM_MODEL = 'hierarchy59';
/** hierarchy109 — source real section (schema template) (DEDALO_HIERARCHY_SOURCE_REAL_SECTION_TIPO). */
export const HIERARCHY_SOURCE_REAL_SECTION = 'hierarchy109';
/** hierarchy125 — active-in-thesaurus flag (DEDALO_HIERARCHY_ACTIVE_IN_THESAURUS_TIPO). */
export const HIERARCHY_ACTIVE_IN_THESAURUS = 'hierarchy125';
/** hierarchy61 — scope note of the registry row (component_input_text_large, `string` column). */
export const HIERARCHY_SCOPE_NOTE = 'hierarchy61';
/**
 * hierarchy60 — declared dependencies (component_json, raw `misc` key of the
 * registry row). Defined in the leaf ontology_dependencies.ts (the installer
 * closure imports it config-free); re-exported here with its siblings.
 */
export { HIERARCHY_DEPENDENCIES } from './ontology_dependencies.ts';
/** hierarchytype — grouper TLD namespace for hierarchy typologies. */
export const HIERARCHY_TYPE_TLD = 'hierarchytype';
/** hierarchymtype — grouper TLD namespace for hierarchy model typologies. */
export const HIERARCHY_MODEL_TYPE_TLD = 'hierarchymtype';

// --- Thesaurus tree area buttons / sections ---
/** hierarchy11 — hierarchy-root new button (DEDALO_HIERARCHY_BUTTON_NEW_TIPO). */
export const HIERARCHY_BUTTON_NEW = 'hierarchy11';
/** hierarchy12 — hierarchy-root delete button (DEDALO_HIERARCHY_BUTTON_DELETE_TIPO). */
export const HIERARCHY_BUTTON_DELETE = 'hierarchy12';
/** hierarchy20 — the thesaurus template section (DEDALO_THESAURUS_SECTION_TIPO). */
export const THESAURUS_SECTION = 'hierarchy20';
/** hierarchy38 — thesaurus node new button (DEDALO_THESAURUS_BUTTON_NEW_TIPO). */
export const THESAURUS_BUTTON_NEW = 'hierarchy38';
/** hierarchy39 — thesaurus node delete button (DEDALO_THESAURUS_BUTTON_DELETE_TIPO). */
export const THESAURUS_BUTTON_DELETE = 'hierarchy39';

// --- Structural constants ---
/** dd6 — the section model tipo (SECTION_MODEL). */
export const SECTION_MODEL_TIPO = 'dd6';
/**
 * dd1226 — the `diffusion` model grouper: every model under it (the diffusion
 * domain/element/table/field models, table_alias…) defines PUBLICATION
 * structure. A relation FROM a node of such a model names what is published,
 * not what the node needs to work — the reference classifier
 * (ontology_references.ts) treats it as soft (`diffusion`), never a dependency.
 */
export const DIFFUSION_MODEL_ROOT = 'dd1226';
/**
 * dd260 — the `external_ontology` model: a node of it roots a MAPPING of its
 * ontology to an outside vocabulary (e.g. CIDOC CRM), whose children take
 * their models from that vocabulary's TLD. Read only by tool_import_rdf, when an
 * operator points it at that node; the ontology itself never needs the
 * subtree — the reference classifier (ontology_references.ts) treats references
 * from it as soft (`mapping`), never a dependency.
 */
export const EXTERNAL_ONTOLOGY_MODEL = 'dd260';
/** dd64 — the si/no (yes/no) section (DEDALO_SECTION_SI_NO_TIPO). */
export const YES_NO_SECTION = 'dd64';
/** The si/no record ids: 1 = yes, 2 = no. */
export const SI_NO_YES = 1;
export const SI_NO_NO = 2;
/** dd47 — the parent relation type (DEDALO_RELATION_TYPE_PARENT_TIPO). */
export const RELATION_TYPE_PARENT = 'dd47';
/** dd48 — the children relation type (DEDALO_RELATION_TYPE_CHILDREN_TIPO). */
export const RELATION_TYPE_CHILDREN = 'dd48';
/** dd151 — the link relation type (DEDALO_RELATION_TYPE_LINK). */
export const RELATION_TYPE_LINK = 'dd151';
/** dd96 — the index relation type (DEDALO_RELATION_TYPE_INDEX_TIPO). */
export const RELATION_TYPE_INDEX = 'dd96';
/** dd153 — the projects section (DEDALO_SECTION_PROJECTS_TIPO). */
export const PROJECTS_SECTION = 'dd153';
/** dd128 — the users section (DEDALO_SECTION_USERS_TIPO). */
export const USERS_SECTION = 'dd128';
/**
 * The language every ontology REGISTRY row (matrix_ontology_main) is filed
 * under: hierarchy8 points at THIS code's lg1 record (resolved from the
 * installation's langs section, never a hard-coded id). It is a registry
 * convention, not a structure or label language — there is no lg1 record for
 * `lg-nolan`, so the registry needs a real language, and it is fixed so a
 * label-fallback choice (DEDALO_STRUCTURE_LANG) can never re-file the registry
 * (owner decision D7, WC-2026-11-04-ontology-machine-names).
 *
 * There is deliberately NO "structure lang" constant any more: the old
 * STRUCTURE_LANG mixed four roles (a node's machine name — now
 * dd_ontology.machine_name; the label fallback — labels.ts
 * ONTOLOGY_LABEL_FALLBACK_LANG; this registry lang; the tld descriptor —
 * DATA_NOLAN). Each site states which one it means.
 */
export const REGISTRY_LANG = 'lg-spa';
/**
 * lg-nolan — the code of data without language: a constant, never a setting. Spelled once, in
 * config/data_langs.ts (src/config may not import src/core).
 */
export const DATA_NOLAN = NO_LANG;
