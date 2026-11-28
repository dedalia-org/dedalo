/**
 * RCD-25 gate — the limiter's IDENTITY must be the unit an attacker cannot cheaply
 * multiply, and its STATE must stay bounded whatever the attacker sends.
 *
 * An IPv6 end site is handed a /64 (often a /56 or /48): rotating the low 64 bits is free,
 * so keying on the exact address gave every request a fresh 100-token bucket AND a fresh
 * Map entry. These gates rotate 1000 addresses inside one /64 and require the quota to
 * hold; they spell one address four ways (compressed, expanded, zoned, IPv4-mapped) and
 * require one bucket; and they flood a capped limiter with distinct identities and require
 * the map to stop growing AND the overflow to stay metered.
 */
import { describe, test, expect, setSystemTime, afterEach } from 'bun:test';
import { checkRateLimit, createRateLimiter } from '../src/security/rate-limiter';
import { rateLimitKey } from '../src/security/rate-limit-key';
import { setSocketIp } from '../src/security/client-ip';
import { RateLimitError } from '../src/errors';
import { config } from '../src/config';

afterEach(() => {
  setSystemTime();
});

const fromSocket = (ip: string) => {
  const req = new Request('http://localhost/test');
  setSocketIp(req, ip);
  return req;
};

/** The n-th address of a /64, varying all four low hextets. */
const inPrefix = (prefix: string, n: number) =>
  `${prefix}:${(n & 0xffff).toString(16)}:${((n * 7919) & 0xffff).toString(16)}:${(n >> 4).toString(16)}:${(n % 13).toString(16)}`;

/** Count how many of `attempts` requests the limiter admitted. */
function admitted(attempts: number, request: (i: number) => Request, check = checkRateLimit): number {
  let ok = 0;
  for (let i = 0; i < attempts; i++) {
    try {
      check(request(i));
      ok++;
    } catch (error) {
      if (!(error instanceof RateLimitError)) throw error;
    }
  }
  return ok;
}

describe('RCD-25: one IPv6 /64 is one client', () => {
  test('1000 rotating addresses in one /64 share ONE quota (default limiter, socket path)', () => {
    const ok = admitted(1000, i => fromSocket(inPrefix('2001:db8:25:1', i)));
    expect(ok).toBe(config.RATE_LIMIT_RPM);
  });

  test('1000 rotating addresses through the trusted X-Forwarded-For entry share ONE quota', () => {
    const ok = admitted(
      1000,
      i => new Request('http://localhost/test', { headers: { 'x-forwarded-for': inPrefix('2001:db8:25:2', i) } }),
    );
    expect(ok).toBe(config.RATE_LIMIT_RPM);
  });

  test('a neighbouring /64 is a different client', () => {
    admitted(config.RATE_LIMIT_RPM, i => fromSocket(inPrefix('2001:db8:25:3', i)));
    expect(() => checkRateLimit(fromSocket('2001:db8:25:3::1'))).toThrow(RateLimitError);
    expect(() => checkRateLimit(fromSocket('2001:db8:25:4::1'))).not.toThrow();
  });

  test('one IPv4 client spelled as IPv4-mapped IPv6 is the same bucket', () => {
    admitted(config.RATE_LIMIT_RPM, () => fromSocket('198.51.100.25'));
    expect(() => checkRateLimit(fromSocket('::ffff:198.51.100.25'))).toThrow(RateLimitError);
    expect(() => checkRateLimit(fromSocket('::FFFF:c633:6419'))).toThrow(RateLimitError);
    expect(() => checkRateLimit(fromSocket('198.51.100.26'))).not.toThrow();
  });
});

describe('rateLimitKey canonical form', () => {
  test('every spelling of one /64 yields one key', () => {
    const spellings = [
      '2001:db8:25:5::1',
      '2001:0DB8:0025:0005:0000:0000:0000:0001',
      '[2001:db8:25:5::1]',
      '2001:db8:25:5::1%eth0',
      '2001:db8:25:5:ffff:ffff:ffff:ffff',
    ];
    const keys = new Set(spellings.map(ip => rateLimitKey(ip, 64)));
    expect(keys.size).toBe(1);
  });

  test('the prefix length is honoured: /56 groups what /64 separates', () => {
    expect(rateLimitKey('2001:db8:25:600::1', 64)).not.toBe(rateLimitKey('2001:db8:25:6ff::1', 64));
    expect(rateLimitKey('2001:db8:25:600::1', 56)).toBe(rateLimitKey('2001:db8:25:6ff::1', 56));
    expect(rateLimitKey('2001:db8:25:600::1', 128)).not.toBe(rateLimitKey('2001:db8:25:600::2', 128));
  });

  test('a prefix that is not a multiple of 16 masks inside the hextet', () => {
    expect(rateLimitKey('2001:db8:25:7::', 60)).toBe(rateLimitKey('2001:db8:25:f::', 60));
    expect(rateLimitKey('2001:db8:25:7::', 60)).not.toBe(rateLimitKey('2001:db8:25:17::', 60));
  });

  test('IPv4 (plain, mapped, embedded-dotted) canonicalizes to the dotted quad', () => {
    expect(rateLimitKey('203.0.113.9', 64)).toBe('203.0.113.9');
    expect(rateLimitKey('::ffff:203.0.113.9', 64)).toBe('203.0.113.9');
    expect(rateLimitKey('::ffff:cb00:7109', 64)).toBe('203.0.113.9');
    expect(rateLimitKey('[::ffff:203.0.113.9]', 64)).toBe('203.0.113.9');
  });

  test('a network key cannot collide with an IPv4 key or with verbatim text', () => {
    expect(rateLimitKey('::cb00:7109', 64)).not.toBe(rateLimitKey('203.0.113.9', 64));
    // verbatim text spelling a rendered network must not land in that network's bucket
    expect(rateLimitKey('0:0:0:0:0:0:0:0/64', 64)).not.toBe(rateLimitKey('::', 64));
  });

  test('text that is not an address is kept verbatim (anonymous, garbage)', () => {
    expect(rateLimitKey('anonymous', 64)).toBe('anonymous');
    expect(rateLimitKey('1::2::3', 64)).toBe('1::2::3');
    expect(rateLimitKey('1:2:3:4:5:6:7', 64)).toBe('1:2:3:4:5:6:7');
    expect(rateLimitKey('1:2:3:4:5:6:7:8:9', 64)).toBe('1:2:3:4:5:6:7:8:9');
    expect(rateLimitKey('12345::1', 64)).toBe('12345::1');
    expect(rateLimitKey('1:2:3:4:5:6:7:8::9::a', 64)).toBe('1:2:3:4:5:6:7:8::9::a');
  });
});

describe('RCD-25: the bucket map is bounded', () => {
  test('distinct identities beyond the cap do not grow the map, and share one metered overflow bucket', () => {
    const limiter = createRateLimiter({ maxTokens: 5, maxBuckets: 50, ipv6Prefix: 64 });

    // 50 distinct /64s fill the map; each keeps its own full quota.
    for (let i = 0; i < 50; i++) limiter.check(fromSocket(`2001:db8:${(0x2500 + i).toString(16)}::1`));
    expect(limiter.size()).toBe(50);

    // 1000 more distinct /64s: none gets its own entry, and together they get ONE quota.
    const ok = admitted(
      1000,
      i => fromSocket(`2001:db8:${(0x3000 + i).toString(16)}::1`),
      req => limiter.check(req),
    );
    expect(limiter.size()).toBe(50);
    expect(ok).toBe(5);

    // the clients already in the map keep their own state (not evicted, not reset)
    expect(() => limiter.check(fromSocket('2001:db8:2500::9'))).not.toThrow();

    // the overflow bucket is metered per window like any other: exhausted now, full next window
    expect(() => limiter.check(fromSocket('2001:db8:4000::1'))).toThrow(RateLimitError);
    setSystemTime(new Date(Date.now() + 61_000));
    expect(() => limiter.check(fromSocket('2001:db8:4001::1'))).not.toThrow();
  });

  test('the sweep reclaims buckets once idle for a whole window (they would refill to full)', () => {
    const limiter = createRateLimiter({ maxTokens: 5, maxBuckets: 50, ipv6Prefix: 64 });
    for (let i = 0; i < 50; i++) limiter.check(fromSocket(`10.25.0.${i}`));
    expect(limiter.size()).toBe(50);

    setSystemTime(new Date(Date.now() + 30_000));
    limiter.sweep();
    expect(limiter.size()).toBe(50);

    setSystemTime(new Date(Date.now() + 31_000));
    limiter.sweep();
    expect(limiter.size()).toBe(0);
  });

  test('an ACTIVE client survives the sweep while the map is under pressure (review of RCD-25)', () => {
    // A client is active (well under quota) across one window while a flood holds every other
    // slot. Reclaiming by lastRefill dropped it at the sweep; the flood then refilled the map and
    // the client fell into the drained shared overflow.
    const limiter = createRateLimiter({ maxTokens: 100, maxBuckets: 50, ipv6Prefix: 64 });
    const legit = () => fromSocket('198.51.100.77');
    const t0 = Date.now();
    limiter.check(legit());
    for (let i = 0; i < 49; i++) limiter.check(fromSocket(`2001:db8:${(0x5000 + i).toString(16)}::1`));
    for (const dt of [20_000, 40_000, 59_000]) {
      setSystemTime(new Date(t0 + dt));
      limiter.check(legit());
    }

    setSystemTime(new Date(t0 + 61_000));
    limiter.sweep();
    expect(limiter.size()).toBe(1); // the idle flood is gone, the active client is not

    // a fresh flood fills the map and drains the overflow
    admitted(
      1000 + 200,
      i => fromSocket(`2001:db8:${(0x6000 + i).toString(16)}::1`),
      req => limiter.check(req),
    );
    expect(limiter.size()).toBe(50);
    expect(() => limiter.check(legit())).not.toThrow();
  });

  test('at the cap a newcomer takes the least-recently-seen slot when it is idle, without waiting for the sweep', () => {
    const limiter = createRateLimiter({ maxTokens: 5, maxBuckets: 50, ipv6Prefix: 64 });
    const t0 = Date.now();
    // the FIRST inserted entry stays active; the other 49 go idle
    limiter.check(fromSocket('198.51.100.78'));
    for (let i = 0; i < 49; i++) limiter.check(fromSocket(`10.26.0.${i}`));
    setSystemTime(new Date(t0 + 59_000));
    limiter.check(fromSocket('198.51.100.78'));

    // no sweep: two newcomers each get their OWN bucket (10 admitted, not the overflow's 5)
    setSystemTime(new Date(t0 + 61_000));
    const okA = admitted(5, () => fromSocket('2001:db8:7000::1'), req => limiter.check(req));
    const okB = admitted(5, () => fromSocket('2001:db8:7001::1'), req => limiter.check(req));
    expect(okA + okB).toBe(10);
    expect(limiter.size()).toBe(50);

    // the active client was not the slot taken: it still has its own (partly spent) bucket
    expect(admitted(5, () => fromSocket('198.51.100.78'), req => limiter.check(req))).toBe(5);
  });

  test('at the cap a newcomer never takes a slot that is not idle for a window', () => {
    const limiter = createRateLimiter({ maxTokens: 3, maxBuckets: 2, ipv6Prefix: 64 });
    const t0 = Date.now();
    const a = () => fromSocket('2001:db8:2527::1');
    admitted(3, a, req => limiter.check(req));
    limiter.check(fromSocket('2001:db8:2528::1'));
    setSystemTime(new Date(t0 + 59_000));
    admitted(10, i => fromSocket(`2001:db8:${(0x8000 + i).toString(16)}::1`), req => limiter.check(req));
    expect(limiter.size()).toBe(2);
    expect(() => limiter.check(a())).toThrow(RateLimitError); // still exhausted, not laundered
  });

  test('an exhausted client stays exhausted while the map is full (overflow does not launder state)', () => {
    const limiter = createRateLimiter({ maxTokens: 3, maxBuckets: 2, ipv6Prefix: 64 });
    const a = () => fromSocket('2001:db8:2525::1');
    admitted(3, a, req => limiter.check(req));
    limiter.check(fromSocket('2001:db8:2526::1'));
    expect(() => limiter.check(a())).toThrow(RateLimitError);
    expect(() => limiter.charge(a(), 1)).toThrow(RateLimitError);
  });
});
