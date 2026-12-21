/**
 * P2-15 / plan Q5.2 — an element's `properties.diffusion.service_name` is judged ONCE
 * (src/core/diffusion_bridge/service_name.ts), by every side that turns it into a directory.
 *
 * Before the fix only the publish compiler checked the grammar; the record-delete door
 * (diffusion_delete.ts resolvePublishedFile → unlinkPublishedFiles) took the ontology value
 * as it stood, so a `service_name` edited to `../../escape` made a record delete UNLINK a file
 * outside the diffusion files root.
 *
 * LEGS:
 *   T  the accessor truth table — absent / invalid / valid, the traversal and type cases;
 *   C  a census (Babel AST over src/** + tools/<tool>/server/**, floored): no engine file but
 *      the judge READS a `service_name` property (`.service_name`, `['service_name']`, a
 *      destructured `service_name`), so a new door cannot re-read it raw. Planted red;
 *   D  the delete door: an element whose effective identity declares `../../escape` is
 *      TERMINAL and the file planted at the escaped path survives; a valid name still unlinks
 *      under the root; a VALID name whose directory is a symlink leading out of the root is
 *      PENDING (resolveInside, src/core/security/path_confinement.ts) and the file it leads to
 *      survives — and judged AGAIN under the door's lock, so a link swapped in while the door
 *      waited is caught before the unlink; a valid name whose record address climbs out
 *      (`../../../x`) is terminal by the containment itself. The element identity is injected (spyOn the diffusion_map door the
 *      delete side reads), the files live in a MARKED scratch media root.
 */

import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	__test as diffusionDeleteTest,
	unlinkPublishedFiles,
} from '../../src/core/diffusion_bridge/diffusion_delete.ts';
import * as diffusionMap from '../../src/core/diffusion_bridge/diffusion_map.ts';
import {
	elementServiceName,
	SERVICE_NAME_GRAMMAR,
} from '../../src/core/diffusion_bridge/service_name.ts';
import { type AstNode, readsProperty, walkAst } from '../helpers/ast_walk.ts';
import { ENGINE_SERVER_FLOOR, engineServerFiles, parseProgram } from '../helpers/door_census.ts';
import { markMediaRoot } from '../helpers/media_scratch_root.ts';
import { scratchDir } from '../helpers/scratch_dir.ts';

const JUDGE = 'src/core/diffusion_bridge/service_name.ts';

describe('T: the service_name judge', () => {
	const props = (service_name: unknown) => ({ diffusion: { type: 'xml', service_name } });
	test.each([
		[null, 'absent'],
		[{}, 'absent'],
		[{ diffusion: 'xml' }, 'absent'],
		[{ diffusion: ['service_name'] }, 'absent'],
		[props(undefined), 'absent'],
		[props(null), 'absent'],
		[props(''), 'absent'],
		[props('web_catalogue-2'), 'valid'],
		[props('A'), 'valid'],
		[props('x'.repeat(64)), 'valid'],
		[props('x'.repeat(65)), 'invalid'],
		[props('..'), 'invalid'],
		[props('.'), 'invalid'],
		[props('../../escape'), 'invalid'],
		[props('a/b'), 'invalid'],
		[props('a\\b'), 'invalid'],
		[props('%2e%2e'), 'invalid'],
		[props('.hidden'), 'invalid'],
		[props('with space'), 'invalid'],
		[props('svc\0'), 'invalid'],
		[props(5), 'invalid'],
		[props(['svc']), 'invalid'],
		[props({ name: 'svc' }), 'invalid'],
	] as const)('%j → %s', (properties, kind) => {
		expect(elementServiceName(properties).kind).toBe(kind);
	});

	test('a valid verdict carries the name; an invalid one carries the raw value', () => {
		expect(elementServiceName(props('svc'))).toEqual({ kind: 'valid', name: 'svc' });
		expect(elementServiceName(props('../x'))).toEqual({ kind: 'invalid', raw: '../x' });
		expect(SERVICE_NAME_GRAMMAR.test('..')).toBe(false);
	});
});

/** Every read of a `service_name` property in a program: its 1-based lines. */
function serviceNameReads(program: AstNode): number[] {
	const lines: number[] = [];
	walkAst(program.body, [], (node) => {
		const read =
			(node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression') &&
			readsProperty(node, 'service_name');
		const destructured =
			node.type === 'ObjectPattern' &&
			(node.properties as AstNode[]).some(
				(entry) =>
					entry.type === 'ObjectProperty' && (entry.key as AstNode).name === 'service_name',
			);
		if (read || destructured) {
			lines.push(
				((node.loc as { start: { line: number } } | undefined)?.start.line ?? 0) as number,
			);
		}
	});
	return lines;
}

describe('C: no engine file reads service_name but the judge', () => {
	test('census over src/** + tools/<tool>/server/**', () => {
		const files = engineServerFiles();
		expect(files.length).toBeGreaterThanOrEqual(ENGINE_SERVER_FLOOR);
		const offenders: string[] = [];
		let judgeReads = 0;
		for (const { file, source } of files) {
			if (!source.includes('service_name')) continue;
			const reads = serviceNameReads(parseProgram(file, source));
			if (file === JUDGE) judgeReads = reads.length;
			else for (const line of reads) offenders.push(`${file}:${line}`);
		}
		// the judge itself is in the corpus and is seen reading it (the census is not blind)
		expect(judgeReads).toBeGreaterThan(0);
		expect(offenders).toEqual([]);
	});

	test('planted: a raw read, an optional read, a computed read and a destructure red', () => {
		for (const planted of [
			'const s = props.diffusion.service_name;',
			'const s = props?.diffusion?.service_name;',
			"const s = props.diffusion['service_name'];",
			'const { service_name } = props.diffusion;',
		]) {
			expect(serviceNameReads(parseProgram('planted.ts', planted)).length).toBe(1);
		}
		expect(serviceNameReads(parseProgram('planted.ts', '// service_name in prose')).length).toBe(0);
	});
});

describe('D: the delete door never turns an invalid name into a path', () => {
	const OUTER = scratchDir('ts_service_name_escape');
	const ROOT = join(OUTER, 'root');
	const SECTION = 'zzsvcname1';
	const ELEMENT = 'zzsvcname9';
	let identity: ReturnType<typeof spyOn> | null = null;

	function declare(serviceName: unknown): void {
		identity?.mockRestore();
		identity = spyOn(diffusionMap, 'getElementIdentity').mockResolvedValue({
			tipo: ELEMENT,
			realTipo: null,
			properties: { diffusion: { type: 'xml', service_name: serviceName } },
		});
	}

	beforeAll(() => {
		markMediaRoot(OUTER);
		markMediaRoot(ROOT);
	});
	afterEach(() => {
		identity?.mockRestore();
		identity = null;
	});
	afterAll(() => {
		rmSync(OUTER, { recursive: true, force: true });
	});

	test('`../../escape` is terminal; the file at the escaped path survives', async () => {
		// <root>/xml/../../escape = <outer>/escape — outside the root, inside the scratch tree
		const escaped = join(OUTER, 'escape');
		mkdirSync(escaped, { recursive: true });
		const victim = join(escaped, `${SECTION}_7.xml`);
		writeFileSync(victim, 'not a published file');
		declare('../../escape');
		const outcome = await unlinkPublishedFiles(ELEMENT, 'xml', SECTION, 7, ROOT);
		// the JUDGE answered (not the containment behind it)
		expect(outcome).toMatchObject({
			kind: 'terminal',
			reason: expect.stringContaining('invalid service_name'),
		});
		expect(existsSync(victim)).toBe(true);
	});

	test('a valid name with a record address that climbs out is terminal; the file survives', async () => {
		// a corrupt dd1758 address (`../../../lexout/zz`) under a VALID service name: the
		// containment (containedFile) answers, lexically — the judge passed it
		const climbed = join(OUTER, 'lexout');
		mkdirSync(climbed, { recursive: true });
		const victim = join(climbed, 'zz_7.xml');
		writeFileSync(victim, 'not a published file');
		mkdirSync(join(ROOT, 'xml', 'testsvc'), { recursive: true });
		declare('testsvc');
		const outcome = await unlinkPublishedFiles(ELEMENT, 'xml', '../../../lexout/zz', 7, ROOT);
		expect(outcome).toMatchObject({
			kind: 'terminal',
			reason: expect.stringContaining('outside the files root'),
		});
		expect(existsSync(victim)).toBe(true);
	});

	test('a link swapped in while the door waited for its lock is judged again: pending, the file survives', async () => {
		const outside = join(OUTER, 'swapped_outside');
		mkdirSync(outside, { recursive: true });
		const victim = join(outside, `${SECTION}_6.xml`);
		writeFileSync(victim, 'not a published file');
		const dir = join(ROOT, 'xml', 'swapsvc');
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, `${SECTION}_6.xml`), 'published');
		declare('swapsvc');
		let swapped = false;
		// stillOwed runs UNDER the door's lock, after the first judgement: the swap lands
		// between the two, as a racing writer's would
		const outcome = await unlinkPublishedFiles(ELEMENT, 'xml', SECTION, 6, ROOT, async () => {
			rmSync(dir, { recursive: true, force: true });
			symlinkSync(outside, dir);
			swapped = true;
			return true;
		});
		expect(swapped).toBe(true);
		expect(outcome).toEqual({ kind: 'pending', reason: diffusionDeleteTest.LINK_LEADS_OUT });
		expect(existsSync(victim)).toBe(true);
	});

	test('a valid name whose directory links out of the root is pending; the outside file survives', async () => {
		const outside = join(OUTER, 'outside_dir');
		mkdirSync(outside, { recursive: true });
		const victim = join(outside, `${SECTION}_9.xml`);
		writeFileSync(victim, 'not a published file');
		mkdirSync(join(ROOT, 'xml'), { recursive: true });
		symlinkSync(outside, join(ROOT, 'xml', 'linksvc'));
		declare('linksvc');
		const outcome = await unlinkPublishedFiles(ELEMENT, 'xml', SECTION, 9, ROOT);
		expect(outcome.kind).toBe('pending');
		expect(existsSync(victim)).toBe(true);
	});

	test('a valid name still unlinks under the root', async () => {
		const dir = join(ROOT, 'xml', 'testsvc');
		mkdirSync(dir, { recursive: true });
		const published = join(dir, `${SECTION}_8.xml`);
		writeFileSync(published, 'x');
		declare('testsvc');
		expect(await unlinkPublishedFiles(ELEMENT, 'xml', SECTION, 8, ROOT)).toEqual({
			kind: 'unpublished',
		});
		expect(existsSync(published)).toBe(false);
	});
});
