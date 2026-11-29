/**
 * THE PUBLICATION-HOST OPERATOR PAGES (clarity plan P3, 2026-11-29): the one page that was
 * `docs/install/publication_host.md` is a hub plus one page per path. The doc gates read them
 * through this list, so a page added, renamed or removed is one edit here — and
 * publication_host_operator_doc.test.ts holds the list equal to the files on disk.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const REPO_ROOT = join(import.meta.dir, '..', '..');

/** Each page by its role, repo-relative. */
export const PUBLICATION_HOST_PAGES = Object.freeze({
	hub: 'docs/install/publication_host.md',
	concepts: 'docs/install/publication_host_concepts.md',
	oneMachine: 'docs/install/publication_host_one_machine.md',
	twoMachines: 'docs/install/publication_host_two_machines.md',
	init: 'docs/install/publication_host_init.md',
	manual: 'docs/install/publication_host_manual.md',
	rhel: 'docs/install/publication_host_rhel.md',
	operations: 'docs/install/publication_host_operations.md',
	troubleshooting: 'docs/install/publication_host_troubleshooting.md',
} as const);

export type PublicationHostPage = keyof typeof PUBLICATION_HOST_PAGES;

/** One page's text. */
export function publicationHostPage(role: PublicationHostPage): string {
	return readFileSync(join(REPO_ROOT, PUBLICATION_HOST_PAGES[role]), 'utf8');
}

/** Every page, in reading order, as one text: for gates that hold a fact wherever it lives. */
export function publicationHostDocs(): string {
	return (Object.keys(PUBLICATION_HOST_PAGES) as PublicationHostPage[])
		.map((role) => publicationHostPage(role))
		.join('\n');
}
