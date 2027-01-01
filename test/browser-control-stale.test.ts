import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const source = readFileSync('extension/browser-control.js', 'utf8')
  .replace(/^import .*\n/, '').replace('export function ', 'function ');

type Params = { expression?: string; type?: string };
type Reply = { value: { tabId: string; pageId: string; attached?: boolean; screenshotId?: string } };

/** Lets every bounded wait elapse on the fake clock, then reports the call's own outcome. */
async function outcome<T>(work: Promise<T>): Promise<T> {
  work.catch(() => undefined);
  await vi.advanceTimersByTimeAsync(6000);
  return work;
}
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

/** One attached tab whose page can move at a chosen CDP call, as a single-page app does. */
async function fixture() {
  const tab: { id: number; url: string; status: string; pendingUrl?: string } = { id: 7, url: 'https://mail.invalid/', status: 'complete' };
  const hooks: { before?: (method: string, params: Params) => unknown } = {};
  const sent: { method: string; params: Params }[] = [];
  const chrome = {
    storage: { session: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) } },
    permissions: { contains: vi.fn(async () => true) },
    tabs: { get: vi.fn(async () => ({ ...tab })) },
    scripting: { executeScript: vi.fn(async () => []) },
    debugger: { attach: vi.fn(async () => {}), detach: vi.fn(async () => {}), getTargets: vi.fn(async () => [{ tabId: 7, attached: true }]),
      sendCommand: vi.fn(async (_target: unknown, method: string, params: Params = {}) => {
        sent.push({ method, params });
        const answer = await hooks.before?.(method, params);
        if (answer) return answer;
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame', url: tab.url } } };
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
        if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 100, clientHeight: 100, scale: 1 } };
        if (method === 'Page.captureScreenshot') return { data: 'AAAA' };
        if (method === 'Runtime.evaluate' && params.expression?.includes('"snapshot"')) return { result: { value: { text: 'Current page', refs: [], elements: 0 } } };
        if (method === 'Runtime.evaluate' && params.expression?.includes('"point"')) return { result: { value: { x: 5, y: 5 } } };
        return { result: { value: { value: true } } };
      }) }
  };
  const create = runInNewContext(`${source};createBrowserControl`, { browserPage: () => {}, boundedBrowserValue: () => {}, browserFramePoint: () => {},
    crypto: { randomUUID }, navigator: { userAgent: 'Chrome' }, Date, setTimeout, clearTimeout, TextEncoder, URL });
  const control = create(chrome, async () => ({ ok: true, data: { allowed: true, epoch: 'epoch', policy: { read: true, write: true }, requests: [] } }));
  await control.pump();
  const call = (tool: string, args: Record<string, unknown> = {}) => outcome<Reply>(control.execute({ id: randomUUID(), epoch: 'epoch', owner: 'session:owner',
    conversationId: null, tool, args: { tabId: 7, ...args }, expiresAt: Date.now() + 25_000 }));
  const move = () => control.event({ tabId: 7 }, 'Page.navigatedWithinDocument', {});
  const attached = await call('browser_tabs', { action: 'attach' });
  await control.event({ tabId: 7 }, 'Runtime.executionContextCreated', { context: { id: 2, auxData: { isDefault: true, frameId: 'frame' } } });
  sent.length = 0;
  return { chrome, control, call, move, hooks, sent, tab, pageId: attached.value.pageId as string };
}

describe('a page that changes under a browser tool', () => {
  it('answers a script aimed at the previous page with the current one, without running it', async () => {
    const { call, move, sent, pageId } = await fixture();
    await move();
    const result = await call('browser_evaluate', { pageId, expression: 'sendMail()' });
    expect(result.value).toMatchObject({ accepted: false, dispatched: false, pageChanged: true, text: 'Current page' });
    expect(result.value.pageId).not.toBe(pageId);
    expect(sent.some(row => row.params.expression?.includes('sendMail()'))).toBe(false);
    // The pageId it was given works at once.
    await call('browser_evaluate', { pageId: result.value.pageId, expression: 'sendMail()' });
    expect(sent.filter(row => row.params.expression?.includes('sendMail()'))).toHaveLength(1);
  });

  it.each([
    ['browser_action', { action: 'click', ref: 'old:1' }],
    ['browser_navigate', { action: 'url', url: 'https://other.invalid/' }]
  ])('does not dispatch %s on a page the model has not seen', async (tool, args) => {
    const { call, move, sent, pageId } = await fixture();
    await move();
    expect((await call(tool, { pageId, ...args })).value).toMatchObject({ dispatched: false, text: 'Current page' });
    expect(sent.some(row => /^Input\.|^Page\.navigate/.test(row.method))).toBe(false);
  });

  it('recovers from a ref of an earlier snapshot', async () => {
    const { call, sent, pageId } = await fixture();
    expect((await call('browser_action', { pageId, action: 'click', ref: 'old:1' })).value).toMatchObject({ dispatched: false, pageId, text: 'Current page' });
    expect(sent.some(row => row.method.startsWith('Input.'))).toBe(false);
  });

  it('says that input may have taken effect when its first click moved the page', async () => {
    const { call, move, hooks, sent } = await fixture();
    const shot = (await call('browser_screenshot')).value;
    hooks.before = async (method, params) => { if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') await move(); };
    const result = await call('browser_action', { pageId: shot.pageId, action: 'click', x: 5, y: 5, screenshotId: shot.screenshotId, clickCount: 2 });
    expect(result.value).toMatchObject({ dispatched: true, pageChanged: true, text: 'Current page' });
    expect(sent.filter(row => row.params.type === 'mousePressed')).toHaveLength(1);
  });

  it('repeats a snapshot and a screenshot that crossed a page change', async () => {
    const { call, move, hooks } = await fixture();
    for (const [tool, method] of [['browser_snapshot', 'Runtime.evaluate'], ['browser_screenshot', 'Page.captureScreenshot']] as const) {
      let moves = 2;
      hooks.before = async current => { if (current === method && moves > 0) { moves -= 1; await move(); } };
      expect((await call(tool)).value.tabId).toMatch(/:7$/);
      expect(moves).toBe(0);
    }
  });

  it('keeps the same debugger when the page moves during attachment', async () => {
    const { chrome, call, move, hooks } = await fixture();
    await call('browser_tabs', { action: 'release' });
    chrome.debugger.attach.mockClear(); chrome.debugger.detach.mockClear();
    let moves = 1;
    hooks.before = async method => { if (method === 'Runtime.evaluate' && moves > 0) { moves -= 1; await move(); } };
    expect((await call('browser_tabs', { action: 'attach' })).value.attached).toBe(true);
    expect(chrome.debugger.attach).toHaveBeenCalledTimes(1);
    expect(chrome.debugger.detach).not.toHaveBeenCalled();
  });

  it('waits for a destination that is still loading', async () => {
    const { call, tab, pageId } = await fixture();
    tab.pendingUrl = 'https://mail.invalid/next';
    setTimeout(() => { delete tab.pendingUrl; }, 250);
    expect((await call('browser_evaluate', { pageId, expression: 'sendMail()' })).value).toMatchObject({ dispatched: false, text: 'Current page' });
  });

  it('keeps the original refusal, within the bounded wait, when the page never stops moving', async () => {
    const { call, move, hooks, pageId } = await fixture();
    await move();
    hooks.before = async method => { if (method === 'Runtime.evaluate') await move(); };
    await expect(call('browser_evaluate', { pageId, expression: 'sendMail()' })).rejects.toThrow(/PAGE_STALE: navigation invalidated/);
  });

  it('does not read a tab that was released meanwhile', async () => {
    const { control, call, move, pageId, hooks } = await fixture();
    await move();
    hooks.before = async method => { if (method === 'Page.getFrameTree') { await move(); await control.detached({ tabId: 7 }); } };
    await expect(call('browser_evaluate', { pageId, expression: 'sendMail()' })).rejects.toThrow(/PAGE_STALE/);
  });
});
