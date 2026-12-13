/**
 * `provision init --questions` — EVERY QUESTION THIS HOST WOULD BE ASKED, WITH ITS WHY AND WHAT
 * EACH ANSWER DOES (clarity plan P5): the census behind the "never ask what a machine knows"
 * ratchet (§3.1), and a review aid — an operator (or a reviewer) reads the whole conversation
 * before starting it.
 *
 * HOW IT IS COUNTED: not by a second description of the run, but by RUNNING the run's own asking
 * code (run.ts: the decisions through settleDecisions, the confirmation, the API configuration
 * through api_ask.ts) on a prompter that answers nothing real — it takes what Enter takes, or a
 * stand-in value where a question has no default — and writes down every question it was put.
 * So the census cannot name a question the run does not ask, nor miss one it does
 * (tests/init_run.test.ts holds the census equal to what a real run asked the scripted operator).
 *
 * Nothing is changed and nothing is typed: a dry run. No secret can appear — none is asked for.
 *
 * PURE, ZERO-DEPENDENCY.
 */
import { allApiQuestions } from './api_questions';
import { classifyDecision, isTypedOption } from './decision_class';
import { helpLine } from './help';
import { decideHint, itemShownLines, sanitizeLine } from './report';
import type { Item, Prompter } from './types';

/** How a question is answered. */
export type QuestionKind = 'choice' | 'typed_choice' | 'value' | 'secret' | 'confirm';

export interface AskedQuestion {
	readonly kind: QuestionKind;
	/** The decision's title, or the prompt's label. */
	readonly title: string;
	readonly why: string;
	/** A decision's options: what each is and does. */
	readonly options: readonly {
		readonly label: string;
		readonly effect: string;
		readonly recommended: boolean;
		readonly typed: boolean;
	}[];
	/** A value's default (what Enter takes), when it has one. */
	readonly enter?: string;
	/** A decision's `--decide` line (report.ts decideHint): the one place its id is named. */
	readonly hint?: string;
	/** A decision's troubleshooting address (help.ts helpLine). */
	readonly help?: string;
	/** What the decision shows with it (report.ts itemShownLines): what its options call "shown above". */
	readonly shown?: readonly string[];
}

/** Stand-ins for the values that have no default (each inside its grammar; never written anywhere). */
const STAND_IN_VALUE = 'stand_in';
const STAND_IN_SECRET = 'stand-in-secret';

const EARLIER_ANSWER = 'the answer you gave to the question it follows';

const CONFIRM_WHY = 'nothing is changed on this server before you say yes here';

/** What Enter (or the first acting option, where Enter settles nothing) answers a decision with. */
function censusAnswer(item: Item): string | null {
	const { enter } = classifyDecision(item);
	if (enter !== null) return enter;
	const options = item.options ?? [];
	return (
		(
			options.find((option) => option.id === item.defaultOption) ??
			options.find(isTypedOption) ??
			options[0]
		)?.id ?? null
	);
}

function decisionQuestion(item: Item): AskedQuestion {
	return {
		kind: classifyDecision(item).kind === 'typed' ? 'typed_choice' : 'choice',
		title: item.title,
		why: item.why ?? '',
		hint: decideHint(item),
		help: helpLine(item.id),
		shown: itemShownLines(item),
		options: (item.options ?? []).map((option) => ({
			label: option.label,
			effect: option.effect,
			recommended: option.id === item.defaultOption,
			typed: isTypedOption(option),
		})),
	};
}

/** The prompter of the census, and what it was asked. */
export function censusPrompter(): { readonly prompter: Prompter; readonly asked: AskedQuestion[] } {
	const asked: AskedQuestion[] = [];
	const whys = new Map(allApiQuestions().map((question) => [question.label, question.why]));
	const value = (kind: 'value' | 'secret', label: string, enter?: string): void => {
		// A default built from an earlier answer (v1 follows v2's account and database) is said so, never as the stand-in.
		const shown =
			enter === undefined || enter === ''
				? undefined
				: enter.includes(STAND_IN_VALUE)
					? EARLIER_ANSWER
					: enter;
		asked.push({
			kind,
			title: label,
			why: whys.get(label) ?? '',
			options: [],
			...(shown === undefined ? {} : { enter: shown }),
		});
	};
	const prompter: Prompter = {
		interactive: true,
		showOnce: () => {},
		confirm: async (question) => {
			asked.push({ kind: 'confirm', title: question, why: CONFIRM_WHY, options: [] });
			return true;
		},
		choose: async (item) => {
			asked.push(decisionQuestion(item));
			return censusAnswer(item);
		},
		visible: async (label, defaultValue) => {
			value('value', label, defaultValue ?? undefined);
			return defaultValue ?? STAND_IN_VALUE;
		},
		secret: async (label) => {
			value('secret', label);
			return STAND_IN_SECRET;
		},
	};
	return { prompter, asked };
}

const KIND_WORDS: Readonly<Record<QuestionKind, string>> = Object.freeze({
	choice: 'a numbered choice',
	typed_choice: 'a numbered choice, confirmed by typing yes',
	value: 'a value you type',
	secret: 'a secret: typed twice, never shown',
	confirm: 'yes or no',
});

function questionBlock(question: AskedQuestion, number: number): string[] {
	const lines = [
		`  ${number}. ${question.title}  (${KIND_WORDS[question.kind]})`,
		`       Why: ${question.why}`,
	];
	if (question.enter !== undefined) lines.push(`       Enter takes: ${question.enter}`);
	// Before the options, which refer to these lines as "shown above" (indented under the question).
	for (const line of question.shown ?? []) lines.push(`   ${line}`);
	question.options.forEach((option, index) => {
		const marks = [
			option.recommended ? 'recommended' : null,
			option.typed ? 'asks you to type yes' : null,
		].filter(Boolean);
		lines.push(
			`       ${index + 1}) ${option.label}${marks.length > 0 ? ` (${marks.join(', ')})` : ''}`,
			`            ${option.effect}`,
		);
	});
	if (question.hint !== undefined) lines.push(`       ${question.hint}`);
	if (question.help !== undefined) lines.push(`       ${question.help}`);
	return lines;
}

/** How many of each kind (the ratchet's numbers). */
export function questionCounts(
	asked: readonly AskedQuestion[],
): Readonly<Record<QuestionKind, number>> {
	const counts: Record<QuestionKind, number> = {
		choice: 0,
		typed_choice: 0,
		value: 0,
		secret: 0,
		confirm: 0,
	};
	for (const question of asked) counts[question.kind] += 1;
	return counts;
}

/** A question asked only when something the run meets says so (not counted with the others). */
export interface ConditionalQuestion {
	/** When it is asked, completing "asked only if …". */
	readonly when: string;
	readonly question: AskedQuestion;
}

/** Something only the operator can do, which a real run stops at before its first question. */
export interface Prerequisite {
	readonly title: string;
	readonly commands: readonly string[];
}

/** One prerequisite as printed: its title and commands made inert for a terminal (report.ts law). */
function prerequisiteLines(title: string, commands: readonly string[]): string[] {
	return [
		`  - ${sanitizeLine(title)}`,
		...commands.map((command) => `      $ ${sanitizeLine(command)}`),
	];
}

/**
 * The census as it is printed. `first`: what a real run stops at BEFORE its first question (init
 * cannot do it) — named first, with its commands; the questions listed are what the run asks once
 * it is done.
 */
export function questionLines(
	asked: readonly AskedQuestion[],
	first: readonly Prerequisite[] = [],
	conditional: readonly ConditionalQuestion[] = [],
	yours: readonly Prerequisite[] = [],
): string[] {
	const counts = questionCounts(asked);
	const lines: string[] = [];
	if (first.length > 0) {
		lines.push(
			'provision init: before its first question the run stops until you have done this by hand (init cannot do it):',
		);
		for (const { title, commands } of first) {
			lines.push(...prerequisiteLines(title, commands));
		}
		lines.push(
			'provision init: once that is done, the run asks what is listed below (what you do by hand may add or remove a question: list them again then)',
		);
	}
	lines.push(
		asked.length === 0
			? 'provision init: this host would be asked nothing'
			: asked.length === 1
				? 'provision init: the one question this host would be asked (nothing was changed, nothing was typed):'
				: `provision init: the ${asked.length} questions this host would be asked, in order (nothing was changed, nothing was typed):`,
		...asked.flatMap((question, index) => questionBlock(question, index + 1)),
	);
	for (const { when, question } of conditional) {
		lines.push(
			`provision init: asked only if ${when}:`,
			...questionBlock(question, 1).map((line) => line.replace(/^ {2}1\. /, '  - ')),
		);
	}
	if (yours.length > 0) {
		lines.push(
			'provision init: and what init cannot do, which is not asked — the run lists it at its end, with what to run:',
		);
		for (const { title, commands } of yours) {
			lines.push(...prerequisiteLines(title, commands));
		}
	}
	if (asked.length > 0) {
		lines.push(
			`provision init: ${asked.length} in all: numbered choices ${counts.choice + counts.typed_choice} (of them confirmed by typing yes: ${counts.typed_choice}), typed values ${counts.value}, secrets ${counts.secret}, yes-or-no ${counts.confirm}`,
		);
	}
	return lines;
}
