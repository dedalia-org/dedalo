/**
 * TRIPWIRE (plan Q5.4; audit P1-1 / P2-7 / P2-8): ONE judge decides where an AI
 * request goes, and every outbound AI provider builder consults it.
 *
 * The judge: `classifyEndpoint` (src/core/security/endpoint_class.ts) on the SSRF
 * guard's own address classes, and `endpointEgress` / `egressDecision`
 * (src/ai/egress_decision.ts) on top of it. The defect class it closes is a LABEL
 * standing in for an ADDRESS: `llmIsExternal: Boolean(endpoint)` (localhost judged
 * external, P2-7), `provider: 'local'` by default (a vendor URL judged local, P2-8),
 * and a text embedder with no egress question at all (P1-1).
 *
 * Three legs:
 *  (a) THE SHARED TRUTH TABLE, driven through EVERY surface — the judge itself, the
 *      text sidecar, the `ask` LLM, the multimodal sidecar and its builder, the
 *      assistant's model catalog, the vision refusal. Each must give the same answer
 *      for every row: a surface with a private copy of the rule disagrees somewhere.
 *  (b) THE IMPORT-GRAPH CENSUS (ssrf_one_guard style, on test/helpers/door_census.ts):
 *      the TRANSMITTING provider classes are DERIVED from the AST — a class that
 *      implements an AI provider contract (or extends one that does) and reaches the
 *      network (`fetch` / a `fetchImpl`) — and every engine module that CONSTRUCTS one
 *      must import src/ai/egress_decision.ts and CALL its decision. Floored corpus,
 *      planted violations.
 *  (c) The private-network class is a strict refinement of the guard's non-public
 *      tables (never a looser second table).
 */

import { describe, expect, test } from 'bun:test';
import { AnthropicProvider } from '../../src/ai/agent/anthropic_provider.ts';
import { judgeTurnRequest, questionEntry } from '../../src/ai/agent/egress_door.ts';
import { agentModelCatalog } from '../../src/ai/agent/model_catalog.ts';
import { OpenAiCompatProvider } from '../../src/ai/agent/openai_compat_provider.ts';
import {
	egressDecision,
	endpointEgress,
	imageEgressPolicy,
	sectionsEgressClass,
} from '../../src/ai/egress_decision.ts';
import { visionEgressRefusal } from '../../src/ai/identify/vision.ts';
import { llmEgress } from '../../src/ai/rag/ask_config.ts';
import { SidecarEmbeddingProvider } from '../../src/ai/rag/embedding_provider.ts';
import { HttpLlmProvider } from '../../src/ai/rag/llm_provider.ts';
import { buildMultimodalProvider } from '../../src/ai/rag/multimodal_config.ts';
import { SidecarMultimodalProvider } from '../../src/ai/rag/multimodal_embedding_provider.ts';
import {
	isPrivateNetworkIpIn,
	type Nat64Context,
	NO_NAT64,
	PRIVATE_NETWORK_IPV4_CIDRS,
	PRIVATE_NETWORK_IPV6_CIDRS,
	packBlocks,
} from '../../src/core/security/address_verdict.ts';
import { classifyEndpoint, type EndpointLocality } from '../../src/core/security/endpoint_class.ts';
import { isPrivateIp } from '../../src/core/security/ssrf_guard.ts';
import { type AstNode, nameOf, walkAst } from '../helpers/ast_walk.ts';
import {
	ENGINE_SERVER_FLOOR,
	type Exemption,
	engineServerFiles,
	exemptionTable,
	lineOf,
	type PlantedCase,
	parseLinks,
	parseProgram,
	plantedMismatches,
	resolveSpecifier,
	staleExemptions,
} from '../helpers/door_census.ts';

// ---------------------------------------------------------------------------
// (a) The shared truth table
// ---------------------------------------------------------------------------

const TRUTH_TABLE: readonly (readonly [string, EndpointLocality])[] = [
	['', 'none'],
	['   ', 'none'],
	['http://127.0.0.1:8080/v1/chat/completions', 'loopback'],
	['http://127.5.5.5:8085', 'loopback'],
	['http://localhost:8085', 'loopback'],
	['http://LOCALHOST.:8085', 'loopback'],
	['http://embed.localhost:8085', 'off_premises'], // a name: only `localhost` itself is honoured
	['http://[::1]:8085', 'loopback'],
	['http://[::ffff:127.0.0.1]:8085', 'loopback'],
	['http://0.0.0.0:8085', 'loopback'],
	['http://2130706433:8085', 'loopback'], // the URL parser's 127.0.0.1
	['http://10.0.0.5:8080', 'private_network'],
	['http://172.16.0.1', 'private_network'],
	['http://172.31.255.255', 'private_network'],
	['http://192.168.1.20:11434', 'private_network'],
	['http://169.254.10.10', 'private_network'],
	['http://[fd12:3456::7]:8080', 'private_network'],
	['http://[fe80::1]:8080', 'private_network'],
	['http://[::ffff:10.0.0.5]', 'private_network'],
	['http://[64:ff9b::a00:5]', 'off_premises'], // NAT64 well-known never carries a private v4 (RFC 6052 §3.1)
	['http://[64:ff9b::7f00:1]', 'off_premises'], // a NAT64-coated loopback reaches a translator
	['http://[::ffff:0:0]', 'loopback'], // mapped 0.0.0.0
	['http://172.32.0.1', 'off_premises'],
	['http://100.64.0.1:8080', 'off_premises'], // CGNAT / overlay VPN: not the institution's
	['http://192.0.2.10', 'off_premises'], // documentation
	['http://8.8.8.8', 'off_premises'],
	['https://[2001:4860:4860::8888]/v1', 'off_premises'],
	['http://[64:ff9b::808:808]', 'off_premises'],
	['https://api.vendor.example/v1', 'off_premises'],
	['https://10.0.0.5.evil.example/api', 'off_premises'], // a name, not the address
	['https://localhost.attacker.example/api', 'off_premises'],
	['http://gpu-box.lan:8080', 'off_premises'], // a DNS name proves nothing
	['not a url', 'off_premises'],
	['127.0.0.1:11434', 'off_premises'], // no scheme ⇒ unparseable
	['ftp://127.0.0.1/model', 'off_premises'],
	// Carriers that are NOT authoritative for the accept side, and block edges.
	['http://[2002:a00:5::]', 'off_premises'], // 6to4 tunnel carrying 10.0.0.5
	['http://[2001:0:a00:5::]', 'off_premises'], // Teredo
	['http://[::ffff:0:a00:5]', 'off_premises'], // SIIT
	['http://[64:ff9b:1::a00:5]', 'off_premises'], // local-use NAT64 (RFC 8215)
	['http://[::a00:5]', 'off_premises'], // IPv4-compatible (deprecated)
	['http://[fec0::1]', 'off_premises'], // site-local (deprecated)
	['http://9.255.255.255', 'off_premises'],
	['http://11.0.0.0', 'off_premises'],
	['http://172.15.255.255', 'off_premises'],
	['http://192.167.255.255', 'off_premises'],
	['http://192.169.0.0', 'off_premises'],
	['http://169.253.255.255', 'off_premises'],
	['http://169.255.0.0', 'off_premises'],
	['http://[fbff:ffff::1]', 'off_premises'],
];

const offPremises = (locality: EndpointLocality): boolean => locality === 'off_premises';

/** A URL the catalog's zod `.url()` accepts (the catalog refuses the rest before judging). */
function catalogAcceptsUrl(endpoint: string): boolean {
	try {
		new URL(endpoint);
		return endpoint.trim() !== '';
	} catch {
		return false;
	}
}

describe('(a) the shared truth table, through every surface', () => {
	test('the judge itself', () => {
		const wrong = TRUTH_TABLE.filter(([url, want]) => classifyEndpoint(url).locality !== want);
		expect(wrong).toEqual([]);
	});

	test('endpointEgress: the address decides, a declared label only tightens', () => {
		for (const [url, want] of TRUTH_TABLE) {
			expect([url, endpointEgress(url).offPremises]).toEqual([url, offPremises(want)]);
			expect([url, endpointEgress(url, true).offPremises]).toEqual([url, true]);
		}
	});

	test('the text embedder (P1-1) and the ask LLM (P2-7)', () => {
		for (const [url, want] of TRUTH_TABLE) {
			if (url.trim() === '') continue; // no sidecar without an endpoint
			expect([url, new SidecarEmbeddingProvider({ endpoint: url }).egress.offPremises]).toEqual([
				url,
				offPremises(want),
			]);
			expect([url, llmEgress({ DEDALO_RAG_LLM_ENDPOINT: url }).offPremises]).toEqual([
				url,
				offPremises(want),
			]);
		}
	});

	test('a tighten-only declaration makes an on-premises gateway external on the text surfaces', () => {
		for (const [url, want] of TRUTH_TABLE) {
			if (url.trim() === '') continue;
			const declared = new SidecarEmbeddingProvider({ endpoint: url, declaredExternal: true });
			expect([url, declared.egress.offPremises]).toEqual([url, true]);
			const llm = llmEgress({ DEDALO_RAG_LLM_ENDPOINT: url, DEDALO_RAG_LLM_EGRESS: 'external' });
			expect([url, llm.offPremises]).toEqual([url, true]);
			// Any other value is the address's verdict — never a loosening.
			const other = llmEgress({ DEDALO_RAG_LLM_ENDPOINT: url, DEDALO_RAG_LLM_EGRESS: 'local' });
			expect([url, other.offPremises]).toEqual([url, offPremises(want)]);
		}
	});

	test('the multimodal sidecar and its builder, under the DEFAULT label (P2-8)', () => {
		for (const [url, want] of TRUTH_TABLE) {
			if (url.trim() === '') continue;
			const provider = new SidecarMultimodalProvider({ endpoint: url });
			expect([url, provider.egress().offPremises]).toEqual([url, offPremises(want)]);
			const build = (): unknown =>
				buildMultimodalProvider({
					mediaEnabled: true,
					provider: 'local',
					model: 'test-mm',
					endpoint: url,
					apiKey: undefined,
					imageMaxPx: 512,
					imageHybrid: true,
					nearDuplicateSimilarity: 0.93,
					characterizeTopK: 20,
					imageEgressPolicy: 'local_only',
				});
			if (offPremises(want)) expect(build, url).toThrow();
			else expect(build, url).not.toThrow();
		}
	});

	test("the assistant's model catalog and the vision refusal", () => {
		for (const [url, want] of TRUTH_TABLE) {
			if (!catalogAcceptsUrl(url) || !/^https?:/.test(url)) continue;
			const [model] = agentModelCatalog({
				DEDALO_AGENT_MODELS: JSON.stringify([
					{
						id: 'o',
						label: 'O',
						provider: 'openai_compatible',
						model: 'm',
						endpoint: url,
						egress: 'local',
					},
				]),
			});
			expect([url, model?.egress]).toEqual([url, offPremises(want) ? 'external' : 'local']);
			const refusal = visionEgressRefusal(
				{ id: 'o', egress: 'local', endpoint: url, provider: 'openai_compatible' },
				'local_only',
			);
			expect([url, refusal !== null]).toEqual([url, offPremises(want)]);
			// The decline names the ADDRESS reason, not the (already tightened) label.
			if (refusal !== null)
				expect([url, refusal.includes('is not on this host')]).toEqual([url, true]);
		}
		const declared = visionEgressRefusal(
			{
				id: 'o',
				egress: 'external',
				endpoint: 'http://127.0.0.1:8080',
				provider: 'openai_compatible',
			},
			'local_only',
		);
		expect(declared).toContain("declared egress 'external'");
	});

	test('the content half: user input leaves, forbidden or un-opted repository content does not', () => {
		const off = endpointEgress('https://api.vendor.example');
		const on = endpointEgress('http://127.0.0.1:8080');
		const forbidding = { forbiddenSections: new Set(['test3']), allowExternalDefault: true };
		const closed = { forbiddenSections: new Set<string>(), allowExternalDefault: false };
		const open = { forbiddenSections: new Set<string>(), allowExternalDefault: true };
		const records = (sections: string[]) => ({ kind: 'records' as const, sections });
		const decide = (
			egress: typeof off,
			content: Parameters<typeof egressDecision>[0]['content'],
			policy: typeof open,
		) => egressDecision({ egress, content, policy }).allowed;

		expect(decide(on, records(['test3']), forbidding)).toBe(true);
		expect(decide(on, records(['test2']), closed)).toBe(true);
		expect(decide(off, { kind: 'user_input' }, closed)).toBe(true);
		expect(decide(off, records(['test2']), closed)).toBe(false);
		expect(decide(off, records(['test2', 'test3']), forbidding)).toBe(false);
		expect(decide(off, records(['test2']), open)).toBe(true);
		expect(sectionsEgressClass(forbidding, ['test2'])).toBe('public');
		expect(sectionsEgressClass(forbidding, ['test2', 'test3'])).toBe('restricted');
		expect(imageEgressPolicy(new Set(), 'local_only').allowExternalDefault).toBe(false);
		expect(imageEgressPolicy(new Set(), 'allow_external').allowExternalDefault).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// (b) The census: derived contracts, transmitting providers, constructing modules
// ---------------------------------------------------------------------------

const JUDGE_MODULE = 'src/ai/egress_decision.ts';
const JUDGE_CALLS: ReadonlySet<string> = new Set(['endpointEgress', 'egressDecision']);
/** The content decision (the send-site leg's decider root). */
const DECISION_CALL = 'egressDecision';
/** Identifiers that reach the network: global fetch, an injected transport, the harvest door. */
const TRANSPORT_NAMES: ReadonlySet<string> = new Set(['fetch', 'fetchImpl', 'harvestFetch']);

/** Floors: measured 2026-12-20. */
const TRANSMITTING_FLOOR = 5;
const CONSTRUCTING_FLOOR = 4;
const SEND_SITE_FLOOR = 8;
const TRANSPORT_CALL_FLOOR = 4;

/** The key variable the redirect leg gives the Anthropic provider (never a real key). */
const OFFLINE_KEY = 'DEDALO_TEST_OFFLINE_REDIRECT_KEY';

const FUNCTION_TYPES: ReadonlySet<string> = new Set([
	'FunctionDeclaration',
	'FunctionExpression',
	'ArrowFunctionExpression',
	'ClassMethod',
	'ClassPrivateMethod',
	'ObjectMethod',
]);

interface ClassFacts {
	name: string;
	file: string;
	node: AstNode;
	contracts: string[];
	superClass: string | null;
	reachesNetwork: boolean;
}

interface ContractFacts {
	/** Interface name → its methods that take content (≥1 parameter). */
	contentMethods: Map<string, string[]>;
	/** Exported interfaces declared under src/ai/. */
	aiInterfaces: Set<string>;
}

/** A callee's local name: `name(…)` or `this.name(…)` / `this.#name(…)`. */
function localCalleeName(callee: AstNode): string | null {
	if (callee.type === 'Identifier') return callee.name as string;
	if (callee.type === 'MemberExpression' && (callee.object as AstNode).type === 'ThisExpression') {
		return nameOf((callee.property as AstNode).id ?? callee.property);
	}
	return null;
}

/** The declared name of a function node (method key, declaration id, or the binding it is assigned to). */
function functionName(node: AstNode, parent: AstNode | undefined): string {
	if (
		node.type === 'ClassMethod' ||
		node.type === 'ClassPrivateMethod' ||
		node.type === 'ObjectMethod'
	) {
		return nameOf((node.key as AstNode).id ?? node.key);
	}
	const id = node.id as AstNode | null | undefined;
	if (id) return id.name as string;
	if (parent?.type === 'VariableDeclarator') return nameOf(parent.id);
	if (parent?.type === 'ClassProperty' || parent?.type === 'ObjectProperty')
		return nameOf(parent.key);
	return '<anonymous>';
}

/** Every named function in a program, with its node. */
function namedFunctions(program: AstNode): Array<{ name: string; node: AstNode }> {
	const out: Array<{ name: string; node: AstNode }> = [];
	walkAst(program, [], (node, ancestors) => {
		if (!FUNCTION_TYPES.has(node.type)) return;
		const name = functionName(node, ancestors[ancestors.length - 1]);
		if (name !== '<anonymous>') out.push({ name, node });
	});
	return out;
}

/**
 * The module-local names that reach a set of ROOT callees, closed transitively over
 * module-local calls (a helper that calls a helper that calls `fetch`). `rootIdentifiers`
 * counts a bare identifier REFERENCE too (a transport passed along is a reach).
 */
function reachingNames(
	program: AstNode,
	roots: ReadonlySet<string>,
	rootIdentifiers: boolean,
): Set<string> {
	const functions = namedFunctions(program);
	const reaching = new Set<string>(roots);
	let grew = true;
	while (grew) {
		grew = false;
		for (const fn of functions) {
			if (reaching.has(fn.name)) continue;
			if (bodyReaches(fn.node, reaching, rootIdentifiers ? roots : new Set())) {
				reaching.add(fn.name);
				grew = true;
			}
		}
	}
	return reaching;
}

function bodyReaches(
	body: unknown,
	callees: ReadonlySet<string>,
	identifiers: ReadonlySet<string>,
): boolean {
	let found = false;
	walkAst(body, [], (node) => {
		if (found) return;
		if (node.type === 'Identifier' && identifiers.has(node.name as string)) found = true;
		if (node.type === 'CallExpression') {
			const name = localCalleeName(node.callee as AstNode);
			if (name !== null && callees.has(name)) found = true;
		}
	});
	return found;
}

function contractFacts(programs: ReadonlyMap<string, AstNode>): ContractFacts {
	const contentMethods = new Map<string, string[]>();
	const aiInterfaces = new Set<string>();
	for (const [file, program] of programs) {
		walkAst(program, [], (node, ancestors) => {
			if (node.type !== 'TSInterfaceDeclaration') return;
			const name = nameOf(node.id);
			if (file.startsWith('src/ai/') && ancestors.at(-1)?.type === 'ExportNamedDeclaration') {
				aiInterfaces.add(name);
			}
			const members = ((node.body as AstNode).body as AstNode[]) ?? [];
			const methods = members
				.filter((member) => member.type === 'TSMethodSignature')
				.filter((member) => ((member.params as unknown[]) ?? []).length > 0)
				.map((member) => nameOf(member.key));
			contentMethods.set(name, methods);
		});
	}
	return { contentMethods, aiInterfaces };
}

function classFacts(file: string, program: AstNode): ClassFacts[] {
	const reachingLocals = reachingNames(program, TRANSPORT_NAMES, true);
	const out: ClassFacts[] = [];
	walkAst(program, [], (node) => {
		if (node.type !== 'ClassDeclaration') return;
		const id = node.id as AstNode | null;
		if (id === null) return;
		const implemented = (node.implements as AstNode[] | null | undefined) ?? [];
		const superNode = node.superClass as AstNode | null;
		out.push({
			name: id.name as string,
			file,
			node,
			contracts: implemented.map((clause) => nameOf(clause.expression)),
			superClass: superNode?.type === 'Identifier' ? (superNode.name as string) : null,
			reachesNetwork: bodyReaches(node.body, reachingLocals, TRANSPORT_NAMES),
		});
	});
	return out;
}

/** Close a name set over `extends` (a subclass inherits its parent's membership). */
function closeOverExtends(seed: Set<string>, classes: readonly ClassFacts[]): Set<string> {
	const out = new Set(seed);
	let grew = true;
	while (grew) {
		grew = false;
		for (const c of classes) {
			if (c.superClass !== null && out.has(c.superClass) && !out.has(c.name)) {
				out.add(c.name);
				grew = true;
			}
		}
	}
	return out;
}

interface CensusFinding {
	file: string;
	site: string;
	problem: string;
}

interface CensusResult {
	/** The AI provider contracts: exported src/ai/ interfaces some class implements. */
	contracts: Set<string>;
	transmitting: Set<string>;
	/** The content-bearing methods of the contracts a transmitting class implements. */
	sendMethods: Set<string>;
	constructing: Map<string, string[]>;
	/** `file#function` of every send site found (decided or exempt). */
	sendSites: string[];
	/** Transport calls transmitting classes reach. */
	transportCalls: number;
	/** The classes whose transport call was found and judged. */
	transportCallers: Set<string>;
	findings: CensusFinding[];
}

/** Local names a module binds from the judge module, by imported name. */
function judgeBindings(
	file: string,
	source: string,
	known: ReadonlyMap<string, string>,
	imported: ReadonlySet<string>,
): Set<string> {
	const locals = new Set<string>();
	for (const link of parseLinks(file, source).imports) {
		if (resolveSpecifier(file, link.specifier, known) !== JUDGE_MODULE) continue;
		if (imported.has(link.imported) && link.local !== null) locals.add(link.local);
	}
	return locals;
}

function callsAny(program: AstNode, names: ReadonlySet<string>): boolean {
	return bodyReaches(program, names, new Set());
}

/** True when an object-literal argument carries `redirect: 'manual'`. */
function refusesRedirects(call: AstNode): boolean {
	return ((call.arguments as AstNode[]) ?? []).some(
		(arg) =>
			arg.type === 'ObjectExpression' &&
			((arg.properties as AstNode[]) ?? []).some(
				(property) =>
					property.type === 'ObjectProperty' &&
					nameOf(property.key) === 'redirect' &&
					(property.value as AstNode).type === 'StringLiteral' &&
					(property.value as AstNode).value === 'manual',
			),
	);
}

/** What a call's callee may resolve to: a name, a member's name, or either side of `inner ?? fetch`. */
function calleeNames(callee: AstNode): string[] {
	if (callee.type === 'Identifier') return [callee.name as string];
	if (callee.type === 'MemberExpression') return [nameOf(callee.property)];
	if (callee.type === 'ParenthesizedExpression') return calleeNames(callee.expression as AstNode);
	if (callee.type !== 'LogicalExpression') return [];
	return [callee.left, callee.right].flatMap((side) => calleeNames(side as AstNode));
}

interface CodeAt {
	file: string;
	node: AstNode;
}

/**
 * Every function a piece of code names, transitively and across modules (a transport
 * handed to an SDK by a helper is reached by NAME, never by a call in the class: RDA-1527).
 * A module outside the AI tree is not entered: `harvestFetch` is judged where it is called.
 */
function codeReached(
	start: CodeAt,
	programs: ReadonlyMap<string, AstNode>,
	sources: ReadonlyMap<string, string>,
): CodeAt[] {
	const reached: CodeAt[] = [start];
	const seen = new Set<AstNode>([start.node]);
	const named = (file: string, name: string): CodeAt[] => {
		const program = programs.get(file);
		if (program === undefined) return [];
		return namedFunctions(program)
			.filter((fn) => fn.name === name)
			.map((fn) => ({ file, node: fn.node }));
	};
	for (const at of reached) {
		const names = new Set<string>();
		walkAst(at.node, [], (node) => {
			if (node.type === 'Identifier') names.add(node.name as string);
		});
		const imported = parseLinks(at.file, sources.get(at.file) ?? '')
			.imports.filter((link) => link.local !== null && names.has(link.local))
			.flatMap((link) => {
				const file = resolveSpecifier(at.file, link.specifier, sources);
				return file?.startsWith('src/ai/') === true ? named(file, link.imported) : [];
			});
		for (const next of [...[...names].flatMap((name) => named(at.file, name)), ...imported]) {
			if (seen.has(next.node)) continue;
			seen.add(next.node);
			reached.push(next);
		}
	}
	return reached;
}

/** (e) Every transport call a transmitting class makes, in its body or its helpers, refuses redirects. */
function transportFindings(
	classes: readonly ClassFacts[],
	transmitting: ReadonlySet<string>,
	programs: ReadonlyMap<string, AstNode>,
	sources: ReadonlyMap<string, string>,
) {
	const findings = new Map<string, CensusFinding>();
	const calls = new Set<string>();
	const callers = new Set<string>();
	for (const c of classes) {
		if (!transmitting.has(c.name)) continue;
		for (const at of codeReached({ file: c.file, node: c.node }, programs, sources)) {
			walkAst(at.node, [], (node) => {
				if (node.type !== 'CallExpression') return;
				if (!calleeNames(node.callee as AstNode).some((name) => TRANSPORT_NAMES.has(name))) return;
				const site = `${at.file}:${lineOf(node)}`;
				calls.add(site);
				callers.add(c.name);
				if (refusesRedirects(node)) return;
				findings.set(site, {
					file: at.file,
					site: `${c.name}:${lineOf(node)}`,
					problem: "transport call does not refuse redirects (redirect: 'manual')",
				});
			});
		}
	}
	return { findings: [...findings.values()], calls: calls.size, callers };
}

const EXITS: ReadonlySet<string> = new Set([
	'ReturnStatement',
	'ThrowStatement',
	'ContinueStatement',
	'BreakStatement',
]);

/** True when a statement always leaves its block (an exit, or a block ending in one). */
function exits(statement: AstNode): boolean {
	if (EXITS.has(statement.type)) return true;
	const body = statement.type === 'BlockStatement' ? (statement.body as AstNode[]) : [];
	const last = body.at(-1);
	return last !== undefined && EXITS.has(last.type);
}

/** The callee a decision call is (through `await` and a `.allowed`-style member read). */
function decisionCall(expression: unknown, deciders: ReadonlySet<string>): boolean {
	let node = expression as AstNode | null | undefined;
	while (node?.type === 'AwaitExpression' || node?.type === 'MemberExpression') {
		node = (node.type === 'AwaitExpression' ? node.argument : node.object) as AstNode;
	}
	if (node?.type !== 'CallExpression') return false;
	const name = localCalleeName(node.callee as AstNode);
	return name !== null && deciders.has(name);
}

/**
 * True when `send` DEPENDS on a content decision in `fn`: an `if (!<decision>)` that
 * exits, before the send, in a block enclosing it; or an `if (<decision>)` whose
 * consequent holds it. `<decision>` is a decider call, or a variable assigned one. A
 * decision whose result is discarded, or that sits in a sibling branch, decides nothing.
 */
function guardedByDecision(
	fn: AstNode,
	send: AstNode,
	sendAncestors: readonly AstNode[],
	deciders: ReadonlySet<string>,
): boolean {
	const verdicts = new Set<string>();
	walkAst(fn, [], (node) => {
		if (node.type === 'VariableDeclarator' && decisionCall(node.init, deciders))
			verdicts.add(nameOf(node.id));
	});
	const isDecision = (test: unknown): boolean => {
		let found = false;
		walkAst(test, [], (node) => {
			if (decisionCall(node, deciders)) found = true;
			if (node.type === 'Identifier' && verdicts.has(node.name as string)) found = true;
		});
		return found;
	};
	const enclosing = new Set(sendAncestors);
	let guarded = false;
	walkAst(fn, [], (node, ancestors) => {
		if (guarded || node.type !== 'IfStatement' || !isDecision(node.test)) return;
		const negated =
			(node.test as AstNode).type === 'UnaryExpression' && (node.test as AstNode).operator === '!';
		if (enclosing.has(node)) {
			// `if (<decision>) { …send… }`: the send must be in the consequent of a positive test.
			guarded = !negated && enclosing.has(node.consequent as AstNode);
			return;
		}
		const container = ancestors.at(-1);
		guarded =
			negated &&
			node.alternate == null &&
			exits(node.consequent as AstNode) &&
			(node.start as number) < (send.start as number) &&
			container !== undefined &&
			enclosing.has(container);
	});
	return guarded;
}

/** (d) Every content send DEPENDS, in its own function, on a content decision. */
function sendSiteFindings(
	programs: ReadonlyMap<string, AstNode>,
	sources: ReadonlyMap<string, string>,
	sendMethods: ReadonlySet<string>,
	providerClassNodes: ReadonlySet<AstNode>,
	exempt: ReadonlyMap<string, Exemption>,
) {
	const findings: CensusFinding[] = [];
	const sites: string[] = [];
	for (const [file, program] of programs) {
		const decisionLocals = judgeBindings(
			file,
			sources.get(file) ?? '',
			sources,
			new Set([DECISION_CALL]),
		);
		const deciders = reachingNames(program, decisionLocals, false);
		walkAst(program, [], (node, ancestors) => {
			if (node.type !== 'CallExpression') return;
			const callee = node.callee as AstNode;
			if (
				callee.type !== 'MemberExpression' ||
				(callee.object as AstNode).type === 'ThisExpression'
			)
				return;
			if (!sendMethods.has(nameOf(callee.property))) return;
			if (((node.arguments as unknown[]) ?? []).length === 0) return;
			if (ancestors.some((a) => providerClassNodes.has(a))) return; // a provider delegating inward
			// The nearest NAMED function (an inline callback belongs to the function it is written in).
			let fnIndex = ancestors.length - 1;
			while (fnIndex >= 0) {
				const candidate = ancestors[fnIndex] as AstNode;
				const named = functionName(candidate, ancestors[fnIndex - 1]) !== '<anonymous>';
				if (FUNCTION_TYPES.has(candidate.type) && named) break;
				fnIndex--;
			}
			const fn = ancestors[fnIndex];
			const key = `${file}#${fn === undefined ? '<module>' : functionName(fn, ancestors[fnIndex - 1])}`;
			sites.push(key);
			const decided = guardedByDecision(fn ?? program, node, ancestors, deciders);
			if (exempt.has(key)) {
				// An excused site that is ALSO decided keeps an excuse it no longer needs.
				if (decided)
					findings.push({ file, site: key, problem: 'redundant exemption: the send is decided' });
				return;
			}
			if (!decided) {
				findings.push({
					file,
					site: `${key}:${lineOf(node)}`,
					problem: `sends content (.${nameOf(callee.property)}) with no ${DECISION_CALL} before it`,
				});
			}
		});
	}
	return { findings, sites };
}

function census(
	sources: ReadonlyMap<string, string>,
	exempt: ReadonlyMap<string, Exemption> = new Map(),
): CensusResult {
	const programs = new Map<string, AstNode>();
	for (const [file, source] of sources) programs.set(file, parseProgram(file, source));
	const classes = [...programs].flatMap(([file, program]) => classFacts(file, program));
	const { contentMethods, aiInterfaces } = contractFacts(programs);
	const contracts = new Set(
		classes.flatMap((c) => c.contracts).filter((name) => aiInterfaces.has(name)),
	);
	const provider = closeOverExtends(
		new Set(
			classes.filter((c) => c.contracts.some((name) => contracts.has(name))).map((c) => c.name),
		),
		classes,
	);
	const reaches = closeOverExtends(
		new Set(classes.filter((c) => c.reachesNetwork).map((c) => c.name)),
		classes,
	);
	const transmitting = new Set([...provider].filter((name) => reaches.has(name)));

	// The send methods: content-bearing methods of every contract a transmitting class (or its parent) implements.
	const sendMethods = new Set<string>();
	for (const c of classes) {
		if (!transmitting.has(c.name)) continue;
		let cursor: ClassFacts | undefined = c;
		while (cursor !== undefined) {
			for (const contract of cursor.contracts) {
				if (contracts.has(contract))
					for (const m of contentMethods.get(contract) ?? []) sendMethods.add(m);
			}
			const parent: string | null = cursor.superClass;
			cursor = parent === null ? undefined : classes.find((k) => k.name === parent);
		}
	}

	const constructing = new Map<string, string[]>();
	for (const [file, program] of programs) {
		const built = new Set<string>();
		walkAst(program, [], (node) => {
			if (node.type !== 'NewExpression') return;
			const callee = node.callee as AstNode;
			if (callee.type === 'Identifier' && transmitting.has(callee.name as string))
				built.add(callee.name as string);
		});
		if (built.size > 0) constructing.set(file, [...built].sort());
	}
	const findings: CensusFinding[] = [];
	for (const [file, constructs] of constructing) {
		if (file === JUDGE_MODULE) continue;
		const locals = judgeBindings(file, sources.get(file) ?? '', sources, JUDGE_CALLS);
		const site = constructs.join(',');
		if (locals.size === 0)
			findings.push({ file, site, problem: `does not import ${JUDGE_MODULE}` });
		else if (!callsAny(programs.get(file) as AstNode, locals)) {
			findings.push({ file, site, problem: 'imports the judge but never calls it' });
		}
	}
	const providerNodes = new Set(classes.filter((c) => provider.has(c.name)).map((c) => c.node));
	const sends = sendSiteFindings(programs, sources, sendMethods, providerNodes, exempt);
	const transport = transportFindings(classes, transmitting, programs, sources);
	return {
		contracts,
		transmitting,
		sendMethods,
		constructing,
		sendSites: sends.sites,
		transportCalls: transport.calls,
		transportCallers: transport.callers,
		findings: [...findings, ...sends.findings, ...transport.findings],
	};
}

/**
 * Send sites whose content is NOT the repository's, or whose content decision is owned
 * by another named door — each with the reason it needs no egressDecision call here.
 */
const SEND_SITE_EXEMPTIONS = exemptionTable([
	{
		key: 'src/ai/rag/object_retrieval.ts#searchByTextImage',
		reason:
			"the user's own search words are embedded for image search: user input may always leave",
		finding: 'P1-1',
	},
	{
		key: 'src/core/api/handlers/dd_identify_api.ts#buildIdentifyByImage',
		reason:
			"the caller's own uploaded photograph is embedded; an off-premises encoder needs the tool grant and is metered",
		finding: 'P2-8',
	},
	{
		key: 'src/ai/agent/loop.ts#meteredTurn',
		reason:
			'the agent turn carries only sealed or withheld record content: agent_egress_tripwire owns that door',
	},
	{
		key: 'src/ai/identify/vision.ts#proposeFromVision',
		reason:
			'the vision turn is judged by the agent egress door (restrictedSources) and visionEgressRefusal before it is built',
	},
	{
		key: 'src/ai/rag/ask.ts#runAsk',
		reason:
			'every grounding passage carries its sectionsEgressClass verdict and restricted ones never reach an off-premises model (rag_ask)',
		finding: 'P2-7',
	},
]);

function engineSources(): Map<string, string> {
	return new Map(engineServerFiles().map((entry) => [entry.file, entry.source]));
}

/** The engine tree's census, taken once. */
const engineCensus = (() => {
	let taken: (CensusResult & { sources: Map<string, string> }) | undefined;
	return () => {
		if (taken === undefined) {
			const sources = engineSources();
			taken = { ...census(sources, SEND_SITE_EXEMPTIONS), sources };
		}
		return taken;
	};
})();

describe('(b)(d)(e) the census: every transmitting provider is built on the judge, every send is decided, no redirect is followed', () => {
	const { sources, ...result } = engineCensus();

	test('corpus floor: the census reads the engine tree', () => {
		expect(sources.size).toBeGreaterThanOrEqual(ENGINE_SERVER_FLOOR);
	});

	test('the contracts and transmitting provider classes are DERIVED, above the floor', () => {
		for (const name of [
			'EmbeddingProvider',
			'LlmProvider',
			'AgentLlmProvider',
			'MultimodalEmbeddingProvider',
		]) {
			expect(result.contracts.has(name), name).toBe(true);
		}
		expect(result.transmitting.size).toBeGreaterThanOrEqual(TRANSMITTING_FLOOR);
		for (const name of [
			'SidecarEmbeddingProvider',
			'HttpLlmProvider',
			'SidecarMultimodalProvider',
			'OpenAiCompatProvider',
			'AnthropicProvider',
		]) {
			expect(result.transmitting.has(name), name).toBe(true);
		}
		// In-process providers transmit nothing and are not on it.
		for (const name of ['DeterministicHashProvider', 'StubLlmProvider', 'PassThroughReranker']) {
			expect(result.transmitting.has(name), name).toBe(false);
		}
		for (const method of [
			'embed',
			'embedImage',
			'embedTextForImageSearch',
			'generate',
			'createTurn',
		]) {
			expect(result.sendMethods.has(method), method).toBe(true);
		}
	});

	test('the constructing modules, send sites and transport calls are above their floors', () => {
		expect(result.constructing.size).toBeGreaterThanOrEqual(CONSTRUCTING_FLOOR);
		expect(result.sendSites.length).toBeGreaterThanOrEqual(SEND_SITE_FLOOR);
		expect(result.transportCalls).toBeGreaterThanOrEqual(TRANSPORT_CALL_FLOOR);
		// a provider whose transport nobody found is a provider nobody judged
		expect([...result.transmitting].filter((name) => !result.transportCallers.has(name))).toEqual(
			[],
		);
	});

	test('no finding: every builder consults the judge, every send is decided, every transport refuses redirects', () => {
		expect(result.findings).toEqual([]);
	});

	test('no stale exemption: every excused send site still exists', () => {
		expect(staleExemptions(SEND_SITE_EXEMPTIONS, result.sendSites)).toEqual([]);
	});

	test('the judge module is built on the address judge', () => {
		const judge = sources.get(JUDGE_MODULE) ?? '';
		const reached = parseLinks(JUDGE_MODULE, judge).imports.map((link) =>
			resolveSpecifier(JUDGE_MODULE, link.specifier, sources),
		);
		expect(reached).toContain('src/core/security/endpoint_class.ts');
	});

	test('planted violations go red; the compliant shapes stay clean', () => {
		const provider = `
			export interface EmbeddingProvider { embed(t: string[]): Promise<number[][]>; model(): string }
			export interface Reranker { rerank(q: string, hits: string[]): Promise<string[]> }
			async function post(fetchImpl: typeof fetch, body: string) {
				return fetchImpl('x', { method: 'POST', body, redirect: 'manual' });
			}
			export class PlantedSidecar implements EmbeddingProvider {
				constructor(private readonly fetchImpl: typeof fetch = fetch) {}
				model() { return 'm'; }
				async embed(t: string[]) { await this.fetchImpl('x', { redirect: 'manual' }); return []; }
			}
			export class PlantedChild extends PlantedSidecar {}
			export class HelperSidecar implements Reranker {
				async rerank(q: string, hits: string[]) { await post(fetch, q); return hits; }
			}
			export class InProcess implements EmbeddingProvider { model() { return 'm'; } async embed() { return []; } }`;
		const judge = `export function endpointEgress(e: string) { return e; }
			export function egressDecision(x: unknown) { return { allowed: true, x }; }`;
		const base = { 'src/ai/egress_decision.ts': judge, 'src/ai/planted/p.ts': provider };
		const builder = (body: string) => ({
			...base,
			'src/ai/planted/builder.ts': `import { PlantedSidecar, HelperSidecar, PlantedChild, InProcess } from './p.ts';\nimport { endpointEgress, egressDecision } from '../egress_decision.ts';\n${body}`,
		});
		const cases: PlantedCase[] = [
			{
				name: 'constructs a sidecar, no judge import',
				files: {
					...base,
					'src/ai/planted/builder.ts': `import { PlantedSidecar } from './p.ts';\nexport const b = () => new PlantedSidecar();`,
				},
				expect: 'red',
			},
			{
				name: 'constructs a SUBCLASS of a sidecar, no judge import',
				files: {
					...base,
					'src/ai/planted/builder.ts': `import { PlantedChild } from './p.ts';\nexport const b = () => new PlantedChild();`,
				},
				expect: 'red',
			},
			{
				name: 'constructs a provider that transmits through a module helper (a derived Reranker), no judge',
				files: {
					...base,
					'src/ai/planted/builder.ts': `import { HelperSidecar } from './p.ts';\nexport const b = () => new HelperSidecar();`,
				},
				expect: 'red',
			},
			{
				name: 'imports the judge but never calls it',
				files: {
					...base,
					'src/ai/planted/builder.ts': `import { PlantedSidecar } from './p.ts';\nimport { endpointEgress } from '../egress_decision.ts';\nexport const b = () => new PlantedSidecar();`,
				},
				expect: 'red',
			},
			{
				name: 'imports and calls the judge, sends nothing',
				files: builder(
					'export const b = (e: string) => { endpointEgress(e); return new PlantedSidecar(); };',
				),
				expect: 'clean',
			},
			{
				name: 'constructs only an in-process provider',
				files: {
					...base,
					'src/ai/planted/builder.ts': `import { InProcess } from './p.ts';\nexport const b = () => new InProcess();`,
				},
				expect: 'clean',
			},
			{
				name: 'sends repository content with no decision',
				files: builder(
					'export async function index(p: PlantedSidecar, t: string[]) { return p.embed(t); }',
				),
				expect: 'red',
			},
			{
				name: 'decides AFTER the send',
				files: builder(
					'export async function index(p: PlantedSidecar, t: string[]) { const v = await p.embed(t); egressDecision(t); return v; }',
				),
				expect: 'red',
			},
			{
				name: 'decides through a module-local wrapper before the send',
				files: builder(
					'function mayLeave(t: string[]) { return egressDecision(t).allowed; }\nexport async function index(p: PlantedSidecar, t: string[]) { if (!mayLeave(t)) return []; return p.embed(t); }',
				),
				expect: 'clean',
			},
			{
				name: 'decides, but DISCARDS the verdict',
				files: builder(
					'export async function index(p: PlantedSidecar, t: string[]) { egressDecision(t); return p.embed(t); }',
				),
				expect: 'red',
			},
			{
				name: 'decides in a SIBLING branch',
				files: builder(
					'export async function index(p: PlantedSidecar, t: string[], a: boolean) { if (a) { if (!egressDecision(t).allowed) return []; } return p.embed(t); }',
				),
				expect: 'red',
			},
			{
				name: 'a verdict variable guards the send (exit on refusal)',
				files: builder(
					'export async function index(p: PlantedSidecar, t: string[]) { const v = egressDecision(t); if (!v.allowed) throw new Error(); return p.embed(t); }',
				),
				expect: 'clean',
			},
			{
				name: 'the send sits inside a positive decision',
				files: builder(
					'export async function index(p: PlantedSidecar, t: string[]) { if (egressDecision(t).allowed) { return p.embed(t); } return []; }',
				),
				expect: 'clean',
			},
			{
				name: 'a transport call that follows redirects',
				files: {
					...base,
					'src/ai/planted/p.ts': provider.replace(
						"this.fetchImpl('x', { redirect: 'manual' })",
						"this.fetchImpl('x', {})",
					),
				},
				expect: 'red',
			},
			{
				name: 'a module helper that follows redirects',
				files: {
					...base,
					'src/ai/planted/p.ts': provider.replace("body, redirect: 'manual' }", 'body }'),
				},
				expect: 'red',
			},
			...(['', ", redirect: 'manual'"] as const).map(
				(refusal): PlantedCase => ({
					name: `a transport made in another module and handed to an SDK (${refusal || 'follows'})`,
					files: {
						...base,
						'src/ai/planted/transport.ts': `export function bounded(inner?: typeof fetch) { return (i: string, init?: object) => (inner ?? fetch)(i, { ...init${refusal} }); }`,
						'src/ai/planted/sdk.ts': `import { bounded } from './transport.ts';
							import type { EmbeddingProvider } from './p.ts';
							export class SdkProvider implements EmbeddingProvider {
								private readonly client: unknown;
								constructor(options: { fetchImpl?: typeof fetch }) { this.client = new Sdk({ fetch: bounded(options.fetchImpl) }); }
								model() { return 'm'; }
								async embed(t: string[]) { return []; }
							}`,
					},
					expect: refusal === '' ? 'red' : 'clean',
				}),
			),
		];
		expect(plantedMismatches(cases, (planted) => census(planted).findings)).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// (c) The private-network class refines the guard's non-public tables
// ---------------------------------------------------------------------------

/** The first and last address of an IPv4 CIDR, dotted. */
function ipv4Edges(cidr: string): [string, string] {
	const [base, bitsText] = cidr.split('/') as [string, string];
	const bits = Number(bitsText);
	const value = base.split('.').reduce((acc, octet) => acc * 256 + Number(octet), 0);
	const size = 2 ** (32 - bits);
	const toDotted = (n: number) =>
		[24, 16, 8, 0].map((shift) => Math.floor(n / 2 ** shift) % 256).join('.');
	return [toDotted(value), toDotted(value + size - 1)];
}

describe('(c) private-network ⊂ non-public: never a looser second table', () => {
	test('the accept table judges carriers by authority: a discovered prefix never accepts, a declared one does', () => {
		const discovered: Nat64Context = {
			declared: [],
			declaredInvalid: false,
			discovered: packBlocks(['fd00::/96']),
		};
		expect(isPrivateNetworkIpIn('fd00::808:808', discovered)).toBe(false); // the carried v4 is public
		expect(isPrivateNetworkIpIn('fd00::a00:5', discovered)).toBe(false); // discovered reading only
		expect(isPrivateNetworkIpIn('64:ff9b::a00:5', NO_NAT64)).toBe(false); // RFC 6052 §3.1
		expect(isPrivateNetworkIpIn('::ffff:10.0.0.5', NO_NAT64)).toBe(true);
		const declared: Nat64Context = {
			declared: packBlocks(['2001:db8:64::/96']),
			declaredInvalid: false,
			discovered: [],
		};
		expect(isPrivateNetworkIpIn('2001:db8:64::a00:5', declared)).toBe(true);
		expect(isPrivateNetworkIpIn('2001:db8:64::a00:5', NO_NAT64)).toBe(false);
		const invalid: Nat64Context = { declared: [], declaredInvalid: true, discovered: [] };
		expect(isPrivateNetworkIpIn('fd12::7', invalid)).toBe(false); // every IPv6 fails closed
		expect(isPrivateNetworkIpIn('10.0.0.5', invalid)).toBe(true); // IPv4 needs no carrier
	});

	test('both edges of every private-network IPv4 block are non-public to the guard', () => {
		for (const cidr of PRIVATE_NETWORK_IPV4_CIDRS) {
			for (const edge of ipv4Edges(cidr))
				expect([cidr, edge, isPrivateIp(edge)]).toEqual([cidr, edge, true]);
		}
	});

	test('the IPv6 blocks are non-public to the guard and on premises to the judge', () => {
		const samples: Record<string, string[]> = {
			'fc00::/7': ['fc00::', 'fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff'],
			'fe80::/10': ['fe80::', 'febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff'],
		};
		expect(Object.keys(samples).sort()).toEqual([...PRIVATE_NETWORK_IPV6_CIDRS].sort());
		for (const [cidr, edges] of Object.entries(samples)) {
			for (const edge of edges) {
				expect([cidr, edge, isPrivateIp(edge)]).toEqual([cidr, edge, true]);
				expect([cidr, edge, classifyEndpoint(`http://[${edge}]/`).locality]).toEqual([
					cidr,
					edge,
					'private_network',
				]);
			}
		}
	});
});

// ---------------------------------------------------------------------------
// (f) Behaviour: a provider never follows a redirect off the judged address
// ---------------------------------------------------------------------------

describe('(f) a 308 from the judged endpoint is a failure, never a second send', () => {
	/** One content send per transmitting provider; its key is the class name. */
	const turn = judgeTurnRequest(undefined, {
		system: 's',
		tools: [],
		transcript: [questionEntry(undefined, 'restricted question', undefined, undefined)],
	});
	const SENDS: Record<string, (endpoint: string) => Promise<unknown>> = {
		SidecarEmbeddingProvider: (endpoint) =>
			new SidecarEmbeddingProvider({ endpoint }).embed(['restricted text']),
		HttpLlmProvider: (endpoint) =>
			new HttpLlmProvider({ endpoint: `${endpoint}/v1/chat/completions`, model: 'm' }).generate({
				system: 's',
				prompt: 'p',
				context: 'restricted passage',
				passages: [],
			}),
		SidecarMultimodalProvider: (endpoint) =>
			new SidecarMultimodalProvider({ endpoint }).embedTextForImageSearch(['q']),
		OpenAiCompatProvider: (endpoint) =>
			new OpenAiCompatProvider({
				endpoint: `${endpoint}/v1/chat/completions`,
				model: 'm',
			}).createTurn(turn),
		AnthropicProvider: (endpoint) =>
			new AnthropicProvider({
				apiKeyEnvKey: OFFLINE_KEY,
				model: 'm',
				maxRetries: 0,
				// the SDK's own address, aimed at the judged one: the init is what it really sends
				fetchImpl: ((_input: string, init?: RequestInit) =>
					fetch(`${endpoint}/v1/messages`, init)) as unknown as typeof fetch,
			}).createTurn(turn),
	};

	/** Derived by their family's method names, with no transport of their own. */
	const SENDS_NOTHING = ['BaseMultimodalProvider', 'DeterministicMultimodalProvider'];

	test('every transmitting provider the census derives sends exactly once (RDA-1527)', async () => {
		const { transmitting } = engineCensus();
		expect([...Object.keys(SENDS), ...SENDS_NOTHING].sort()).toEqual([...transmitting].sort());
		process.env[OFFLINE_KEY] = 'offline';
		let leaked = 0;
		const elsewhere = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			fetch: () => {
				leaked++;
				return Response.json({ embeddings: [[1]], choices: [{ message: { content: 'x' } }] });
			},
		});
		let judged = 0;
		const front = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			fetch: (request) => {
				judged++;
				return new Response(null, {
					status: 308,
					headers: {
						Location: `http://127.0.0.1:${elsewhere.port}${new URL(request.url).pathname}`,
					},
				});
			},
		});
		const endpoint = `http://127.0.0.1:${front.port}`;
		try {
			for (const [name, send] of Object.entries(SENDS)) {
				judged = 0;
				// each fails in its own way: an empty answer, or a typed or SDK error
				const answer = await send(endpoint).catch(() => 'refused');
				expect({ name, judged, leaked, answer }).toEqual({
					name,
					judged: 1,
					leaked: 0,
					answer: Array.isArray(answer) ? [] : 'refused',
				});
			}
			expect(leaked).toBe(0);
		} finally {
			delete process.env[OFFLINE_KEY];
			front.stop(true);
			elsewhere.stop(true);
		}
	});
});
