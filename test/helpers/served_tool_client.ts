/**
 * A tool's browser modules, loadable in Bun: its own files at the SERVED layout (`tools/`
 * and `core/` siblings), beside a stand-in for every core or lib module they import.
 *
 * `real` names the core modules to copy as they are (pure ones: api_error.js…); any other
 * import resolves to a stub that exports exactly the imported names, each one
 * `stands[name]` or an inert function. So a gate drives the tool's REAL code and states only
 * what the page would have answered.
 */

import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '../..');
const STANDS = '__served_tool_client_stands';
const IMPORT = /(?:import|export)\s+(?:([\w$]+)|\{([^}]*)\})\s+from\s+['"]([^'"]+)['"]/g;

export interface ServedToolClient {
	root: string;
	/** Import a file of the served tree, e.g. `tools/tool_lang/js/tool_lang.js`. */
	// biome-ignore lint/suspicious/noExplicitAny: untyped browser modules
	load: (path: string) => Promise<any>;
}

export function serveToolClient(
	tools: readonly string[],
	stands: Record<string, unknown>,
	real: readonly string[] = [],
): ServedToolClient {
	const root = mkdtempSync(join(tmpdir(), 'dedalo_served_tool_'));
	for (const tool of tools) {
		cpSync(join(ROOT, 'tools', tool, 'js'), join(root, 'tools', tool, 'js'), { recursive: true });
	}
	for (const file of real) {
		mkdirSync(dirname(join(root, file)), { recursive: true });
		cpSync(join(ROOT, 'client', 'dedalo', file), join(root, file));
	}
	const key = `${STANDS}:${root}`;
	(globalThis as Record<string, unknown>)[key] = stands;

	const exported = new Map<string, Set<string>>();
	const files = tools.flatMap((tool) =>
		[...new Bun.Glob('**/*.js').scanSync(join(root, 'tools', tool))].map((file) =>
			join(root, 'tools', tool, file),
		),
	);
	for (const file of [...files, ...real.map((path) => join(root, path))]) {
		for (const [, fallback, named, from] of readFileSync(file, 'utf8').matchAll(IMPORT)) {
			const target = resolve(dirname(file), from as string);
			if (existsSync(target) && !exported.has(target)) continue;
			const names = exported.get(target) ?? new Set<string>();
			exported.set(target, names);
			if (fallback !== undefined) names.add('default');
			for (const part of (named ?? '').split(',')) {
				const name = part.trim().split(/\s+as\s+/)[0] ?? '';
				if (name !== '') names.add(name);
			}
		}
	}
	for (const [target, names] of exported) {
		mkdirSync(dirname(target), { recursive: true });
		const lines = [...names].map((name) => {
			const value = `globalThis[${JSON.stringify(key)}][${JSON.stringify(name)}] ?? function () {}`;
			return name === 'default' ? `export default ${value};` : `export const ${name} = ${value};`;
		});
		writeFileSync(target, `${lines.join('\n')}\n`);
	}
	return { root, load: (path) => import(join(root, path)) };
}

/** The node a tool's `ui.create_dom_element` hands back: what the render code touches of one. */
export class FakeNode {
	children: FakeNode[] = [];
	classes = new Set<string>();
	text = '';
	value: unknown = '';
	disabled = false;
	inert = false;
	style: Record<string, string> = {};
	dataset: Record<string, string> = {};
	listeners = new Map<string, ((event: unknown) => unknown)[]>();
	classList = {
		add: (...names: string[]) => {
			for (const name of names) this.classes.add(name);
		},
		remove: (...names: string[]) => {
			for (const name of names) this.classes.delete(name);
		},
		contains: (name: string) => this.classes.has(name),
		toggle: (name: string, on = !this.classes.has(name)) => {
			if (on) this.classes.add(name);
			else this.classes.delete(name);
			return on;
		},
	};
	get childNodes(): FakeNode[] {
		return this.children;
	}
	set textContent(text: string) {
		this.text = text;
		this.children = [];
	}
	get textContent(): string {
		return [this.text, ...this.children.map((child) => child.textContent)].join('');
	}
	appendChild(child: FakeNode): FakeNode {
		this.children.push(child);
		return child;
	}
	prepend(child: FakeNode): void {
		this.children.unshift(child);
	}
	replaceChildren(...children: FakeNode[]): void {
		this.children = children;
	}
	cloneNode(): FakeNode {
		return this;
	}
	remove(): void {}
	setAttribute(): void {}
	addEventListener(type: string, handler: (event: unknown) => unknown): void {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), handler]);
	}
	/** Fire the handlers, a disabled control's included: the browser alone would stop those. */
	async fire(type: string, event: Record<string, unknown> = {}): Promise<void> {
		for (const handler of this.listeners.get(type) ?? []) {
			await handler({ stopPropagation() {}, preventDefault() {}, target: this, ...event });
		}
	}
	contains(node: FakeNode): boolean {
		return node === this || this.children.some((child) => child.contains(node));
	}
	/** The first descendant (or this node) holding the class. */
	querySelector(selector: string): FakeNode | null {
		const name = selector.split('.').at(-1) ?? '';
		for (const child of this.children) {
			if (child.classes.has(name)) return child;
			const deeper = child.querySelector(selector);
			if (deeper !== null) return deeper;
		}
		return null;
	}
	/** Every descendant holding the class. */
	querySelectorAll(selector: string): FakeNode[] {
		const name = selector.split('.').at(-1) ?? '';
		return this.children.flatMap((child) => [
			...(child.classes.has(name) ? [child] : []),
			...child.querySelectorAll(selector),
		]);
	}
}

/** `ui.create_dom_element` over FakeNode. */
export function fakeElement(options: Record<string, unknown>): FakeNode {
	const node = new FakeNode();
	for (const name of String(options.class_name ?? '').split(' ')) node.classes.add(name);
	node.text = String(options.text_content ?? options.inner_html ?? '');
	node.value = options.value ?? '';
	if (options.parent instanceof FakeNode) options.parent.appendChild(node);
	return node;
}
