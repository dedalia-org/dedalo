/**
 * init/tty.ts — the operator's terminal (spec §1.2 TTY), on fake streams: raw mode on only while a
 * question is open and ALWAYS restored (Enter, Ctrl-C, Ctrl-D, SIGINT); a hidden answer is never
 * echoed and must be typed twice; a decision's default is taken by Enter unless the decision is
 * `typed` (decision_class.ts) or has no default; no TTY answers null.
 * Seam: TtyStreams (input/output/signals); scriptedPrompter is the same contract, scripted.
 */
import { describe, expect, test } from 'bun:test';
import type { TtyInput, TtyOutput, TtySignals } from '../src/provision/init/tty';
import {
  enterAnswer,
  SCRIPTED_ENTER,
  SECRET_ATTEMPTS,
  scriptedPrompter,
  Interrupted,
  TYPED_CONFIRM_PROMPT,
  ttyPrompter,
} from '../src/provision/init/tty';
import type { Item } from '../src/provision/init/types';

class FakeInput implements TtyInput {
  isTTY = true;
  raw: boolean[] = [];
  private listener: ((chunk: Buffer | string) => void) | null = null;
  private readonly pending: (string | Buffer)[] = [];
  /** A string chunk arrives as its UTF-8 bytes; a Buffer chunk arrives as given (a split character). */
  constructor(...chunks: (string | Buffer)[]) {
    this.pending.push(...chunks);
  }
  setRawMode(mode: boolean): void {
    this.raw.push(mode);
  }
  get rawNow(): boolean {
    return this.raw.at(-1) === true;
  }
  on(_event: 'data', listener: (chunk: Buffer | string) => void): void {
    this.listener = listener;
  }
  removeListener(): void {
    this.listener = null;
  }
  resume(): void {
    const chunks = this.pending.splice(0);
    queueMicrotask(() => {
      for (const chunk of chunks) this.listener?.(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });
  }
  pause(): void {}
  type(chunk: string): void {
    this.listener?.(chunk);
  }
}

class FakeOutput implements TtyOutput {
  isTTY = true;
  text = '';
  write(chunk: string): void {
    this.text += chunk;
  }
}

class FakeSignals implements TtySignals {
  listeners: (() => void)[] = [];
  on(_signal: 'SIGINT', listener: () => void): void {
    this.listeners.push(listener);
  }
  removeListener(_signal: 'SIGINT', listener: () => void): void {
    this.listeners = this.listeners.filter(row => row !== listener);
  }
}

function terminal(...chunks: (string | Buffer)[]) {
  const input = new FakeInput(...chunks);
  const output = new FakeOutput();
  const signals = new FakeSignals();
  return { input, output, signals, prompter: ttyPrompter({ input, output, signals }) };
}

const DECISION: Item = {
  id: 'declaration.layout',
  list: 'decision',
  area: 'declaration',
  title: 'layout \x1b[31mred\x1b[0m',
  facts: [],
  commands: [],
  options: [
    {
      id: 'home',
      label: 'the per-site home',
      resolves: 'act',
      effect: 'everything sits beside the website',
    },
    {
      id: 'system',
      label: '/srv and /opt',
      resolves: 'relocate',
      effect: 'the home is not touched',
    },
  ],
  why: 'it decides where the install lives',
  defaultOption: 'home',
  after: [],
  blocking: false,
  optional: false,
  operatorFile: false,
  hostWide: false,
};

/** The same decision with a typed option (an operator file edit): choosing it asks for a typed `yes`. */
const TYPED: Item = {
  ...DECISION,
  id: 'web.vhost.0123abcd',
  title: 'add the include',
  options: [
    {
      id: 'act',
      label: 'do it',
      resolves: 'act',
      confirm: 'typed',
      effect: 'what choosing it does',
    },
    { id: 'manual', label: 'by hand', resolves: 'manual', effect: 'what choosing it does' },
  ],
  defaultOption: 'act',
  operatorFile: true,
};

describe('ttyPrompter', () => {
  test('interactive only when stdin and stdout are TTYs with raw mode', () => {
    expect(terminal().prompter.interactive).toBe(true);
    const t = terminal();
    t.output.isTTY = false;
    expect(ttyPrompter({ input: t.input, output: t.output }).interactive).toBe(false);
    const noRaw = { ...new FakeInput(), isTTY: true, on() {}, removeListener() {}, resume() {}, pause() {} } as TtyInput;
    expect(ttyPrompter({ input: noRaw, output: new FakeOutput() }).interactive).toBe(false);
  });

  test('no TTY: every question answers null / false, and nothing is written to the terminal', async () => {
    const t = terminal('y\r');
    t.input.isTTY = false;
    const prompter = ttyPrompter({ input: t.input, output: t.output });
    expect(await prompter.confirm('Apply?')).toBe(false);
    expect(await prompter.choose(DECISION)).toBeNull();
    expect(await prompter.visible('host', 'localhost')).toBeNull();
    expect(await prompter.secret('password')).toBeNull();
    expect(t.output.text).toBe('');
    expect(t.input.raw).toEqual([]);
  });

  test('confirm: y/yes is true, anything else false; raw mode on while asking, restored after', async () => {
    for (const [typed, answer] of [['y\r', true], ['YES\r', true], ['n\r', false], ['\r', false], ['yes please\r', false]] as const) {
      const t = terminal(typed);
      expect(await t.prompter.confirm('Apply these 3 changes?')).toBe(answer);
      expect(t.input.raw).toEqual([true, false]);
      expect(t.output.text).toStartWith('Apply these 3 changes? [y/N] ');
    }
  });

  test('choose: the decision explains itself — title, why, numbered options with their effect, the recommended one marked; the id is never shown', async () => {
    const t = terminal('2\r');
    expect(await t.prompter.choose(DECISION)).toBe('system');
    const shown = t.output.text;
    expect(shown).toContain('layout red\n');
    expect(shown).toContain('  Why: it decides where the install lives\n');
    expect(shown).toContain('  1) the per-site home (recommended)\n');
    expect(shown).toContain('       everything sits beside the website\n');
    expect(shown).toContain('  2) /srv and /opt\n');
    expect(shown).toContain('       the home is not touched\n');
    expect(shown).toContain('Your choice [1-2, Enter = 1]: ');
    // Internal words stay internal: neither the item id nor an option's code is printed.
    expect(shown).not.toContain(DECISION.id);
    expect(shown).not.toMatch(/\b(home|system):/);
    expect(shown).not.toContain('\x1b');
  });

  // C11 S3#5 (Ubuntu 26): the vhost question said "the two lines shown above" while they were ~30
  // lines up, in the report. The question shows what it changes WITH it — the diff and the
  // commands, after Why and before the options that call them "shown above" — as the census does.
  test('choose: a decision that changes a file shows that change with it, before its options', async () => {
    const t = terminal('1\r');
    const vhost: Item = {
      ...DECISION,
      title: "add the instance's include to /etc/nginx/sites-available/example.org",
      commands: ['nginx -t'],
      diff: { path: '/etc/nginx/sites-available/example.org', unified: '@@ -1 +1,2 @@\n server {\n+    include /etc/x.conf;\n' },
    };
    expect(await t.prompter.choose(vhost)).toBe('home');
    const shown = t.output.text;
    const why = shown.indexOf('  Why: it decides where the install lives\n');
    const diff = shown.indexOf('      diff /etc/nginx/sites-available/example.org:\n');
    const added = shown.indexOf('        +    include /etc/x.conf;\n');
    const command = shown.indexOf('      $ nginx -t\n');
    const first = shown.indexOf('  1) the per-site home');
    expect(why).toBeGreaterThan(-1);
    for (const at of [command, diff, added]) {
      expect(at).toBeGreaterThan(why);
      expect(at).toBeLessThan(first);
    }
    // a decision that shows nothing prints nothing more
    const plain = terminal('1\r');
    await plain.prompter.choose(DECISION);
    expect(plain.output.text).not.toContain('diff ');
  });

  test('choose: a number answers; an unknown answer asks again; an option id is accepted too (scripts)', async () => {
    const t = terminal('nope\r', '7\r', '0\r', 'system\r');
    expect(await t.prompter.choose(DECISION)).toBe('system');
    expect(
      t.output.text.split('is not one of the choices: type a number from 1 to 2'),
    ).toHaveLength(4);
    const one = terminal('1\r');
    expect(await one.prompter.choose(DECISION)).toBe('home');
  });

  test('choose: Enter takes the recommended option', async () => {
    const t = terminal('\r');
    expect(await t.prompter.choose(DECISION)).toBe('home');
    expect(t.input.raw).toEqual([true, false]);
    // …whichever position it is listed in.
    const second = terminal('\r');
    expect(await second.prompter.choose({ ...DECISION, defaultOption: 'system' })).toBe('system');
    expect(second.output.text).toContain('Your choice [1-2, Enter = 2]: ');
  });

  test("choose: an edit of the operator's file is confirmed by typing yes — by number, by Enter or by id; anything else goes back to the choices", async () => {
    for (const pick of ['1\r', '\r', 'act\r']) {
      const t = terminal(pick, 'yes\r');
      expect(await t.prompter.choose(TYPED)).toBe('act');
      expect(t.output.text).toContain('  1) do it (recommended, asks you to type yes)\n');
      expect(t.output.text).toContain(`do it: ${TYPED_CONFIRM_PROMPT}: `);
    }
    // Enter at the confirmation, `y`, or any other word confirms NOTHING: the choices are asked again.
    const t = terminal('1\r', '\r', '1\r', 'y\r', '\r', 'no\r', '2\r');
    expect(await t.prompter.choose(TYPED)).toBe('manual');
    expect(t.output.text.split('not confirmed: nothing was chosen')).toHaveLength(4);
    // The by-hand answer needs no confirmation.
    const manual = terminal('2\r');
    expect(await manual.prompter.choose(TYPED)).toBe('manual');
    expect(manual.output.text).not.toContain(TYPED_CONFIRM_PROMPT);
  });

  test('choose: a recommended answer that is NOT the typed one is taken by Enter as it is; the typed one beside it still asks for yes (the MariaDB account that exists)', async () => {
    const MIXED: Item = {
      ...TYPED,
      options: [
        { id: 'keep', label: 'I know its password', resolves: 'act', effect: 'the account keeps its password' },
        { id: 'reset', label: 'Give it a new password', resolves: 'act', effect: 'init sets a new password', confirm: 'typed' },
      ],
      defaultOption: 'keep',
    };
    const enter = terminal('\r');
    expect(await enter.prompter.choose(MIXED)).toBe('keep');
    expect(enter.output.text).not.toContain(TYPED_CONFIRM_PROMPT);
    // The new password: never on its number alone.
    const refused = terminal('2\r', 'no\r', '2\r', '\r', '\r');
    expect(await refused.prompter.choose(MIXED)).toBe('keep');
    expect(refused.output.text.split('not confirmed: nothing was chosen')).toHaveLength(3);
    const confirmed = terminal('2\r', 'yes\r');
    expect(await confirmed.prompter.choose(MIXED)).toBe('reset');
    expect(confirmed.output.text).toContain(`Give it a new password: ${TYPED_CONFIRM_PROMPT}: `);
  });

  test('choose: a decision that recommends no option takes nothing on Enter and says why', async () => {
    const open: Item = {
      ...DECISION,
      defaultOption: undefined,
      noRecommendation: 'init cannot tell which is the public site',
    };
    const t = terminal('\r', '2\r');
    expect(await t.prompter.choose(open)).toBe('system');
    expect(t.output.text).toContain(
      '  No option is recommended: init cannot tell which is the public site\n',
    );
    expect(t.output.text).toContain(
      'no option is recommended (init cannot tell which is the public site): type a number\n',
    );
    expect(t.output.text).toContain('Your choice [1-2]: ');
    expect(t.output.text).not.toContain('(recommended)');
  });

  test('visible: echoed, backspace edits, an empty answer takes the shown default', async () => {
    const t = terminal('dbx\x7f\x7fb\r');
    expect(await t.prompter.visible('v2 database user', null)).toBe('db');
    expect(t.output.text).toContain('dbx\b \b\b \bb');
    const d = terminal('\r');
    expect(await d.prompter.visible('v2 database host', 'localhost')).toBe('localhost');
    expect(d.output.text).toContain('v2 database host [localhost]: ');
  });

  test('secret: never echoed, typed twice, must match', async () => {
    const t = terminal('s3cret-pw\r', 's3cret-pw\r');
    expect(await t.prompter.secret('v2 database password')).toBe('s3cret-pw');
    expect(t.output.text).not.toContain('s3cret');
    expect(t.output.text).toContain('v2 database password (hidden): ');
    expect(t.output.text).toContain('v2 database password again: ');
  });

  test('secret: a UTF-8 character split across two data chunks is decoded whole (never U+FFFD)', async () => {
    const secret = 'Contraseña-ç🔑';
    const bytes = Buffer.from(`${secret}\r`);
    // Split INSIDE 'ñ' (2 bytes) and inside the emoji (4 bytes), in both entries alike: decoding
    // each chunk alone turned both halves into U+FFFD and the two corrupted entries MATCHED.
    const n = bytes.indexOf(Buffer.from('ñ')) + 1;
    const k = bytes.indexOf(Buffer.from('🔑')) + 2;
    const parts = [bytes.subarray(0, n), bytes.subarray(n, k), bytes.subarray(k)];
    const t = terminal(...parts, ...parts);
    expect(await t.prompter.secret('v2 database password')).toBe(secret);
  });

  test('backspace removes one character: an emoji whole, never half a surrogate pair', async () => {
    const t = terminal('abc🔑\x7fd\r');
    const answer = await t.prompter.visible('v2 database user', null);
    expect(answer).toBe('abcd');
    expect(answer).not.toMatch(/[\uD800-\uDFFF]/);
  });

  test('secret: a mismatch asks again; three mismatches abort (null)', async () => {
    const once = terminal('aaaaaaaa\r', 'bbbbbbbb\r', 'cccccccc\r', 'cccccccc\r');
    expect(await once.prompter.secret('pw')).toBe('cccccccc');
    expect(once.output.text).toContain('the two entries differ; type it again');
    const chunks = Array.from({ length: SECRET_ATTEMPTS }, (_, i) => [`first${i}xx\r`, `other${i}xx\r`]).flat();
    const never = terminal(...chunks);
    expect(await never.prompter.secret('pw')).toBeNull();
    expect(never.output.text).toContain(`the entries did not match ${SECRET_ATTEMPTS} times; aborted`);
    expect(never.input.rawNow).toBe(false);
  });

  test('Ctrl-D ends the question with no answer (null) and restores the terminal', async () => {
    const t = terminal('abc\x04');
    expect(await t.prompter.secret('pw')).toBeNull();
    expect(t.output.text).toContain('aborted by operator; nothing was written for this item');
    expect(t.input.raw).toEqual([true, false]);
    expect(await terminal('\x04').prompter.choose(DECISION)).toBeNull();
    expect(await terminal('\x04').prompter.confirm('Apply?')).toBe(false);
  });

  // C7 campaign 2026-11-30, S1 F5: Ctrl-C ended only the question, and init went on to the next one.
  test('Ctrl-C STOPS INIT at every kind of question: it throws Interrupted (never an answer, never null), the terminal restored', async () => {
    const kinds: readonly [string, (p: ReturnType<typeof terminal>['prompter']) => Promise<unknown>][] = [
      ['secret', p => p.secret('pw')],
      ['choose', p => p.choose(DECISION)],
      ['confirm', p => p.confirm('Apply?')],
      ['visible', p => p.visible('name', 'proposed')],
    ];
    for (const [kind, ask] of kinds) {
      for (const typed of ['\x03', 'abc\x03', '\x1b[\x03']) {
        const t = terminal(typed);
        let thrown: unknown = null;
        const answer = await ask(t.prompter).catch(error => {
          thrown = error;
          return 'threw';
        });
        expect([kind, answer, thrown instanceof Interrupted]).toEqual([kind, 'threw', true]);
        expect(t.input.rawNow).toBe(false);
        expect(t.signals.listeners).toEqual([]);
        expect(t.output.text).not.toContain('aborted by operator');
        expect(t.output.text).toContain('^C');
      }
    }
  });

  test('a typed choice: Ctrl-C at "type yes to confirm" stops init too — it does not go back to the choices', async () => {
    const t = terminal('1\r\x03');
    await expect(t.prompter.choose(TYPED)).rejects.toBeInstanceOf(Interrupted);
    expect(t.input.rawNow).toBe(false);
  });

  test('SIGINT while a question is open restores raw mode and stops init', async () => {
    const t = terminal();
    const pending = t.prompter.secret('pw');
    await Promise.resolve();
    expect(t.signals.listeners).toHaveLength(1);
    t.signals.listeners[0]?.();
    await expect(pending).rejects.toBeInstanceOf(Interrupted);
    expect(t.input.rawNow).toBe(false);
    expect(t.signals.listeners).toEqual([]); // the handler is removed with the question
  });

  // Review of 5d5736d463 S3 #7: stop_signals.ts leaves a SIGINT to an OPEN question (asking()). A
  // count left raised swallows every later Ctrl-C outside a question (nothing withdrawn, no stop).
  test('asking(): true only while a question is open — false before, and after an answer, an abort (Ctrl-D), a Ctrl-C and a throw; a non-TTY prompter never asks', async () => {
    const t = terminal();
    expect(t.prompter.asking?.()).toBe(false);
    const answered = t.prompter.confirm('Apply?');
    await Promise.resolve();
    expect(t.prompter.asking?.()).toBe(true);
    t.input.type('y\r');
    expect(await answered).toBe(true);
    expect(t.prompter.asking?.()).toBe(false);
    const aborted = terminal('\x04');
    expect(await aborted.prompter.choose(DECISION)).toBeNull();
    expect(aborted.prompter.asking?.()).toBe(false);
    const stopped = terminal('\x03');
    await expect(stopped.prompter.secret('pw')).rejects.toBeInstanceOf(Interrupted);
    expect(stopped.prompter.asking?.()).toBe(false);
    const broken = terminal('y\r');
    broken.output.write = () => { throw new Error('the terminal went away'); };
    await expect(broken.prompter.confirm('Apply?')).rejects.toThrow('the terminal went away');
    expect(broken.prompter.asking?.()).toBe(false);
    const pipe = terminal('y\r');
    pipe.input.isTTY = false;
    const notTty = ttyPrompter({ input: pipe.input, output: pipe.output, signals: pipe.signals });
    const unasked = notTty.confirm('Apply?');
    expect(notTty.asking?.()).toBe(false);
    expect(await unasked).toBe(false);
    expect(notTty.asking?.()).toBe(false);
  });

  test('control keys are not part of an answer', async () => {
    // The cursor key's sequence goes whole (it once left '[A' in the answer: init_tty_escape.test.ts).
    const t = terminal('a\x1b[Ab\tc\r');
    expect(await t.prompter.visible('x', null)).toBe('abc');
  });
});

describe('abandon (a TERM/HUP at an open question: C11 S4b F2 review #5)', () => {
  test('an open question is left as its Ctrl-C leaves it: cooked mode again, the prompt line ended', async () => {
    const t = terminal();
    void t.prompter.confirm('Apply 3 changes?');
    await Promise.resolve();
    expect(t.prompter.asking?.()).toBe(true);
    expect(t.input.rawNow).toBe(true);
    t.prompter.abandon?.();
    expect(t.input.rawNow).toBe(false);
    expect(t.output.text).toBe('Apply 3 changes? [y/N] \n');
  });
  test('no question open: nothing written, the mode untouched', async () => {
    const t = terminal('y\r');
    expect(await t.prompter.confirm('Apply?')).toBe(true);
    const [text, modes] = [t.output.text, [...t.input.raw]];
    t.prompter.abandon?.();
    expect(t.output.text).toBe(text);
    expect(t.input.raw).toEqual(modes);
  });
});

describe('scriptedPrompter', () => {
  test('answers from its script and records every question', async () => {
    const p = scriptedPrompter({ confirm: true, choices: { 'declaration.layout': 'system' }, visible: { host: 'db1' }, secrets: { pw: 'x' } });
    expect(p.interactive).toBe(true);
    expect(await p.confirm('Apply?')).toBe(true);
    expect(await p.choose(DECISION)).toBe('system');
    expect(await p.choose({ ...DECISION, id: 'other' })).toBeNull();
    expect(await p.visible('host', 'localhost')).toBe('db1');
    expect(await p.visible('port', '3306')).toBe('3306');
    expect(await p.secret('pw')).toBe('x');
    expect(await p.secret('other')).toBeNull();
    expect(p.asked).toEqual(['confirm Apply?', 'choose declaration.layout', 'choose other', 'visible host', 'visible port', 'secret pw', 'secret other']);
  });

  test('SCRIPTED_ENTER is what Enter ALONE settles: the recommended option of a choose decision; nothing where a yes must then be typed', async () => {
    const p = scriptedPrompter({ choices: { [DECISION.id]: SCRIPTED_ENTER, [TYPED.id]: SCRIPTED_ENTER } });
    expect(await p.choose(DECISION)).toBe('home');
    expect(await p.choose(TYPED)).toBeNull();
    expect(p.asked).toEqual([`choose ${DECISION.id}`, `enter ${DECISION.id}=home`, `choose ${TYPED.id}`, `enter refused ${TYPED.id}`]);
    // The one rule both prompters read.
    expect([enterAnswer(DECISION), enterAnswer(TYPED), enterAnswer({ ...DECISION, defaultOption: undefined })]).toEqual(['home', null, null]);
  });

  test('not interactive: nothing is answered', async () => {
    const p = scriptedPrompter({ interactive: false, confirm: true, choices: { a: 'b' }, secrets: { pw: 'x' } });
    expect(await p.confirm('Apply?')).toBe(false);
    expect(await p.choose(DECISION)).toBeNull();
    expect(await p.visible('host', 'localhost')).toBeNull();
    expect(await p.secret('pw')).toBeNull();
  });
});

describe('showOnce (the pairing package passphrase)', () => {
  test('a terminal: the lines are written, sanitized, without raw mode; not a terminal: nothing', () => {
    const t = terminal();
    t.prompter.showOnce(['  the passphrase:', '      ABCD-EFGH\x1b[2J']);
    expect(t.output.text).toBe('  the passphrase:\n      ABCD-EFGH\n');
    expect(t.input.raw).toEqual([]);
    const pipe = terminal();
    pipe.output.isTTY = false;
    const notTty = ttyPrompter({ input: pipe.input, output: pipe.output, signals: pipe.signals });
    notTty.showOnce(['secret']);
    expect(pipe.output.text).toBe('');
    const scripted = scriptedPrompter();
    scripted.showOnce(['a']);
    expect(scripted.shown).toEqual(['a']);
    const quiet = scriptedPrompter({ interactive: false });
    quiet.showOnce(['a']);
    expect(quiet.shown).toEqual([]);
  });
});
