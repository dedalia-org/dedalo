/**
 * The ONE load census shared by the dd_core_api gates (plan Q3.7):
 * core_api_action_modules_tripwire leg 4 (what an action module may load) and
 * temporal_instance_tripwire (which helpers make an action a write door) judge
 * the SAME load shapes, so a spelling cannot fall between them.
 */
import type { AstNode } from './ast_walk.ts';

/**
 * The argument of a load-shaped node, or undefined: `import` / re-export /
 * `import()` / type import (`import('…').X`) / `import x = require('…')` /
 * `require(…)` / `import.meta.require(…)` / `module.require(…)` /
 * `mock.module(…)`. (A `.resolve` only names a path: what loads it is judged.)
 */
export function loadArgument(node: AstNode): unknown {
	if (
		node.type === 'ImportDeclaration' ||
		node.type === 'ExportNamedDeclaration' ||
		node.type === 'ExportAllDeclaration'
	) {
		return node.source ?? undefined;
	}
	if (node.type === 'ImportExpression') return node.source;
	if (node.type === 'TSImportEqualsDeclaration') {
		const reference = node.moduleReference as AstNode;
		return reference.type === 'TSExternalModuleReference' ? reference.expression : undefined;
	}
	if (node.type === 'TSImportType') return node.source ?? node.argument;
	if (node.type !== 'CallExpression') return undefined;
	const callee = node.callee as AstNode;
	const first = (node.arguments as AstNode[])[0];
	if (callee.type === 'Import') return first;
	if (callee.type === 'Identifier' && callee.name === 'require') return first;
	const property = callee.property as AstNode | undefined;
	const object = callee.object as AstNode | undefined;
	if (
		callee.type === 'MemberExpression' &&
		property?.type === 'Identifier' &&
		property.name === 'require' &&
		(object?.type === 'MetaProperty' || (object?.type === 'Identifier' && object.name === 'module'))
	) {
		return first;
	}
	if (
		callee.type === 'MemberExpression' &&
		object?.type === 'Identifier' &&
		object.name === 'mock' &&
		property?.type === 'Identifier' &&
		property.name === 'module'
	) {
		return first;
	}
	return undefined;
}

/** A resolved specifier as the module file Bun loads: `.js`/`.mjs` → `.ts`, no extension → `.ts`. */
export function asModuleFile(target: string): string {
	if (/\.(?:js|mjs)$/.test(target)) return target.replace(/\.(?:js|mjs)$/, '.ts');
	return /\.[a-z]+$/.test(target) ? target : `${target}.ts`;
}
