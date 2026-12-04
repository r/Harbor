/**
 * The session registry's own behavior: a session's `ttlMinutes` lifetime and
 * `listSessions` filters. Each test loads a fresh registry module, so it
 * starts empty and its cleanup interval runs on this test's fake clock.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionEvent } from '../types';

type Registry = typeof import('../registry')['SessionRegistry'];

const A = 'https://a.example';
const B = 'https://b.example';
const START = new Date('2026-12-04T12:00:00Z');

let registry: Registry;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  vi.resetModules();
  ({ SessionRegistry: registry } = await import('../registry'));
});

afterEach(() => {
  vi.useRealTimers();
});

function create(origin: string, ttlMinutes?: number): string {
  const result = registry.createExplicitSession(origin, {
    capabilities: { llm: {} },
    ...(ttlMinutes !== undefined ? { limits: { ttlMinutes } } : {}),
  });
  expect(result.success).toBe(true);
  return result.sessionId!;
}

describe('a session with ttlMinutes', () => {
  it('is usable until its lifetime runs out, then refused as expired and listed as terminated', () => {
    const id = create(A, 5);

    vi.setSystemTime(START.getTime() + 5 * 60_000 - 1);
    expect(registry.getValidatedSession(id, A).status).toBe('active');

    vi.setSystemTime(START.getTime() + 5 * 60_000 + 1);
    expect(() => registry.getValidatedSession(id, A)).toThrow('Session has expired');
    expect(registry.listSessions({ origin: A })).toEqual([
      expect.objectContaining({ sessionId: id, status: 'terminated' }),
    ]);
    // Once terminated, a later lookup says so rather than expiring it again.
    expect(() => registry.getValidatedSession(id, A)).toThrow('Session has been terminated');
  });

  it('is terminated by the periodic cleanup even if nothing looks it up', () => {
    const id = create(A, 5);
    const events: SessionEvent[] = [];
    registry.subscribe((e) => events.push(e));

    // Cleanup runs every 10 minutes; the session expired at 5.
    vi.advanceTimersByTime(10 * 60_000);

    expect(registry.getSession(id)?.status).toBe('terminated');
    expect(events).toContainEqual({ type: 'session_terminated', sessionId: id, origin: A });
  });

  it('without ttlMinutes has no expiry', () => {
    const id = create(A);
    expect(registry.getSession(id)?.capabilities.limits?.expiresAt).toBeUndefined();

    vi.setSystemTime(START.getTime() + 24 * 60 * 60_000);
    expect(registry.getValidatedSession(id, A).status).toBe('active');
  });
});

describe('listSessions', () => {
  it('filters by origin, status and activeOnly, and lists the most recently active first', () => {
    const a1 = create(A);
    vi.advanceTimersByTime(1_000);
    const a2 = create(A);
    vi.advanceTimersByTime(1_000);
    const b1 = create(B);
    registry.terminateSession(a1, A);
    vi.advanceTimersByTime(1_000);
    registry.touchSession(a1);

    const ids = (opts?: Parameters<Registry['listSessions']>[0]) =>
      registry.listSessions(opts).map((s) => s.sessionId);

    expect(ids()).toEqual([a1, b1, a2]);
    expect(ids({ origin: A })).toEqual([a1, a2]);
    expect(ids({ origin: B })).toEqual([b1]);
    expect(ids({ origin: 'https://none.example' })).toEqual([]);
    expect(ids({ status: 'terminated' })).toEqual([a1]);
    expect(ids({ status: 'active' })).toEqual([b1, a2]);
    expect(ids({ activeOnly: true })).toEqual([b1, a2]);
    expect(ids({ origin: A, activeOnly: true })).toEqual([a2]);
    // 'explicit' is the only session type the registry produces.
    expect(ids({ type: 'explicit' })).toEqual([a1, b1, a2]);
    // The type arrives untyped from runtime messages; an unknown type matches nothing.
    expect(ids({ type: 'implicit' as never })).toEqual([]);
  });

  it('returns summaries, not the sessions themselves', () => {
    create(A);
    const [summary] = registry.listSessions();
    expect(Object.keys(summary).sort()).toEqual(
      ['capabilities', 'createdAt', 'lastActiveAt', 'name', 'origin', 'sessionId', 'status', 'type', 'usage'].sort(),
    );
    expect(summary.capabilities).toEqual({ hasLLM: true, hasBrowserAccess: false });
  });
});
