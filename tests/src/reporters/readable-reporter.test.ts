import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import ReadableReporter from './readable-reporter';

type Fake = Record<string, any>;

function makeReporter(tasks: Fake[]) {
  const idMap = new Map<string, Fake>(tasks.map((t) => [t.id, t]));
  const reporter = new ReadableReporter();
  (reporter as any).ctx = { state: { idMap } };
  return reporter;
}

describe('ReadableReporter hook failures', () => {
  let lines: string[];
  let spy: MockInstance<Parameters<Console['log']>, ReturnType<Console['log']>>;

  beforeEach(() => {
    lines = [];
    spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
      lines.push(a.map(String).join(' '));
    });
  });
  afterEach(() => spy.mockRestore());

  const out = () => lines.join('\n');
  const suite = (id = 's1', name = 'my suite'): Fake => ({ id, type: 'suite', name, tasks: [] });
  const failed = (msg: string) => ({ state: 'fail', errors: [{ message: msg }] });

  it('prints a suite whose beforeAll threw', () => {
    const s = suite();
    const r = makeReporter([s]);
    r.onTaskUpdate([['s1', failed('boom in beforeAll'), undefined] as any]);
    expect(out()).toContain('[hook]');
    expect(out()).toContain('my suite');
    expect(out()).toContain('boom in beforeAll');
    r.onFinished([]);
    expect(out()).toContain('1 setup/teardown failed');
  });

  it('counts an afterAll failure after passing tests', () => {
    const s = suite();
    const t1 = { id: 't1', type: 'test', name: 'a', suite: s };
    const t2 = { id: 't2', type: 'test', name: 'b', suite: s };
    const r = makeReporter([s, t1, t2]);
    r.onTaskUpdate([['t1', { state: 'pass' }, undefined] as any, ['t2', { state: 'pass' }, undefined] as any]);
    r.onTaskUpdate([['s1', failed('boom in afterAll'), undefined] as any]);
    r.onFinished([]);
    expect(out()).toContain('2 passed');
    expect(out()).toContain('1 setup/teardown failed');
  });

  it('prints a file that failed before any task reported', () => {
    const r = makeReporter([]);
    const file = { id: 'f1', type: 'suite', name: 'x.test.ts', filepath: '/x.test.ts', tasks: [], result: failed('Cannot find module x') };
    r.onFinished([file as any]);
    expect(out()).toContain('Cannot find module x');
    expect(out()).toContain('1 setup/teardown failed');
  });

  it('counts a repeated suite pack once', () => {
    const r = makeReporter([suite()]);
    r.onTaskUpdate([['s1', failed('boom'), undefined] as any]);
    r.onTaskUpdate([['s1', failed('boom'), undefined] as any]);
    r.onFinished([]);
    expect(out()).toContain('1 setup/teardown failed');
  });

  it('prints no hook line for a clean run', () => {
    const s = suite();
    const t1 = { id: 't1', type: 'test', name: 'a', suite: s };
    const r = makeReporter([s, t1]);
    r.onTaskUpdate([['t1', { state: 'pass' }, undefined] as any, ['s1', { state: 'pass' }, undefined] as any]);
    r.onFinished([{ id: 'f1', type: 'suite', name: 'f', tasks: [s], result: { state: 'pass' } } as any]);
    expect(out()).not.toContain('setup/teardown');
  });
});
