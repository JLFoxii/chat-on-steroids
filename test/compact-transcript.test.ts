import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';

vi.mock('electron', () => ({
  app: {}, dialog: {}, clipboard: {}, shell: {},
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptStringAsync: async (value: string) => Buffer.from(value, 'utf8'),
    decryptStringAsync: async (buffer: Buffer) => ({ result: buffer.toString('utf8'), shouldReEncrypt: false })
  }
}));

const { defaultConfig, initConfigPath, saveConfig } = await import('../src/main/config.js');
const { initSecretsPath, setSecret } = await import('../src/main/secrets.js');
const { resetBridgeForTests, resumeFromSavedSummary, setBrowserOpener, startBridge, stopBridge } = await import('../src/main/bridge.js');
const { flushDurable, initDurableStore, readDurable } = await import('../src/main/durable.js');
const { getSession, initSessionStore, resetSessionStoreForTests } = await import('../src/main/session/store.js');
const { resetRecorderForTests } = await import('../src/main/session/recorder.js');
const { CONTINUATIONS_STATE, continuationForSession, resetContinuationsForTests, restoreContinuations } =
  await import('../src/main/session/continuation.js');
const { resumeBootstrapMatches } = await import('../src/main/session/handoff.js');
const { BRIDGE_PROTOCOL } = await import('../src/main/version.js');

const PROJECT = 'g-p-11111111222233334444555555555555';
const OTHER_PROJECT = 'g-p-99999999222233334444555555555555';
type Body = Record<string, unknown> & {
  token: string; sessionId: string; commandId: string; chunk: string; error: string; transcript?: boolean;
  command: { text: string; projectEntry?: { id: string; sourceConversationId: string }; attachments: { id: string; name: string; size: number; mimeType: string }[] };
};

let dir: string;
let base: string;
let auth = '';
let chats = 0;

async function post(path: string, body?: unknown): Promise<{ status: number; body: Body }> {
  const response = await fetch(new URL(path, base), {
    method: 'POST',
    headers: { origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop', 'x-extension-protocol': String(BRIDGE_PROTOCOL),
      'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
    body: JSON.stringify(body ?? {})
  });
  return { status: response.status, body: await response.json() as Body };
}

/** A recorded chat with a filed manual ticket. */
async function pressed(): Promise<{ chat: string; sessionId: string; token: string }> {
  const chat = `f0f0${String(++chats).padStart(4, '0')}-1111-4111-8111-111111111111`;
  const recorded = await post('/events', { conversationId: chat, events: [
    { kind: 'user_message', time: Date.now(), text: 'recorded question', messageId: `m-${chats}` }] });
  const filed = await post('/compact', { conversationId: chat, ticket: true });
  expect(filed.body.transcript).toBe(true);
  return { chat, sessionId: recorded.body.sessionId, token: filed.body.token };
}

async function attachedText(commandId: string, client: string, file: { id: string; size: number }): Promise<string> {
  const parts: Buffer[] = [];
  for (let offset = 0; offset < file.size; offset += 512 * 1024) {
    parts.push(Buffer.from((await post('/commands/attachment', { id: commandId, client, attachmentId: file.id, offset })).body.chunk, 'base64'));
  }
  return Buffer.concat(parts).toString('utf8');
}

beforeAll(async () => {
  dir = await makeTempDir('clf-compact-transcript-');
  initConfigPath(dir); initSecretsPath(dir); initSessionStore(dir); initDurableStore(dir);
  const config = defaultConfig();
  await saveConfig({ ...config, sessions: { ...config.sessions, record: true } });
  base = `http://127.0.0.1:${await startBridge()}`;
});
afterAll(async () => { await stopBridge(); resetSessionStoreForTests(); await removeTempDir(dir); });
beforeEach(async () => {
  resetBridgeForTests(); resetRecorderForTests(); resetSessionStoreForTests(); resetContinuationsForTests();
  await flushDurable();
  await setSecret('bridgeToken', '');
  setBrowserOpener(async () => {});
  auth = '';
  auth = (await post('/pair')).body.token;
});

describe('a manual Compact & Resume carries the whole chat', () => {
  it('opens the new chat in the same Project with the transcript attached, and moves the session there', async () => {
    const { chat, sessionId, token } = await pressed();
    // Longer than one 512 KB piece, with text that is more than one byte per character.
    const long = 'é'.repeat(400_000);
    const stored = await post('/compact/transcript', { conversationId: chat, token, project: PROJECT, destination: 'here', messages: [
      { role: 'user', text: 'first question', files: ['cv.pdf'] },
      { role: 'assistant', text: long, files: [] },
      { role: 'user', text: `[[CLF-HANDOFF:${token}]]\n\nChat On Steroids is compacting this conversation`, files: [] }
    ] });
    expect(stored.status).toBe(200);
    const commandId = stored.body.commandId;

    const redeemed = await post('/commands/redeem', { id: commandId, client: 'new-page' });
    const { command } = redeemed.body;
    expect(command.projectEntry).toEqual({ id: PROJECT, sourceConversationId: chat });
    expect(command.text.startsWith(`[[CLF-RESUME:${token}]]\n\nContinuing a Chat On Steroids session that was compacted. The full transcript`)).toBe(true);
    expect(command.text).not.toContain('the brief the previous chat wrote');
    expect(command.attachments).toHaveLength(1);
    expect(command.attachments[0]).toMatchObject({ mimeType: 'text/markdown', name: expect.stringMatching(/\.md$/) as string });
    const markdown = await attachedText(commandId, 'new-page', command.attachments[0]!);
    expect(markdown).toContain('## You\n\nAttached files: cv.pdf\n\nfirst question');
    expect(markdown).toContain(`## ChatGPT\n\n${long}`);
    expect(markdown).not.toContain('CLF-HANDOFF');
    expect((await post('/commands/attachment', { id: commandId, client: 'another-page', attachmentId: command.attachments[0]!.id, offset: 0 })).status).toBe(409);

    const next = `b0b0${String(chats).padStart(4, '0')}-1111-4111-8111-111111111111`;
    const step = { token, commandId, client: 'new-page' };
    expect((await post('/compact', { ...step, destinationAttempt: true })).body['allowed']).toBe(true);
    expect((await post('/compact', { ...step, destinationDispatch: true })).body['armed']).toBe(true);
    expect((await post('/compact', { conversationId: next, token, destinationMessageId: 'first-message' })).body['committed']).toBe(true);
    expect((await getSession(sessionId))?.conversationId).toBe(next);
    expect(resumeBootstrapMatches(command.text, command.text.slice(command.text.indexOf('The full transcript')))).toBe(true);
  });

  it.each([['general', undefined], [OTHER_PROJECT, OTHER_PROJECT]])('honours the chosen destination %s', async (destination, expected) => {
    const { chat, token } = await pressed();
    const stored = await post('/compact/transcript', { conversationId: chat, token, project: PROJECT, destination,
      messages: [{ role: 'user', text: 'question', files: [] }] });
    const { command } = (await post('/commands/redeem', { id: stored.body.commandId, client: 'page' })).body;
    expect(command.projectEntry?.id).toBe(expected);
  });

  it('uses the app\'s own recording when the page could not read the chat', async () => {
    const { chat, token } = await pressed();
    const stored = await post('/compact/transcript', { conversationId: chat, token, project: null, destination: 'here', messages: null });
    const { command } = (await post('/commands/redeem', { id: stored.body.commandId, client: 'page' })).body;
    expect(await attachedText(stored.body.commandId, 'page', command.attachments[0]!)).toContain('## You\n\nrecorded question');
  });

  it('keeps one new chat for a repeated press, also after the app restarts', async () => {
    const { chat, sessionId, token } = await pressed();
    const press = { conversationId: chat, token, project: null, destination: 'here', messages: [{ role: 'user', text: 'question', files: [] }] };
    const first = await post('/compact/transcript', press);
    expect((await post('/compact/transcript', press)).body.commandId).toBe(first.body.commandId);
    const file = continuationForSession(sessionId)?.transcript;
    const saved = await readDurable(CONTINUATIONS_STATE);
    resetContinuationsForTests();
    await restoreContinuations(saved as Parameters<typeof restoreContinuations>[0]);
    expect(file).toBeTruthy();
    expect(continuationForSession(sessionId)?.transcript).toEqual(file);
  });

  it('refuses the export once the old chat may already be writing the brief', async () => {
    const { chat, token } = await pressed();
    await post('/compact', { conversationId: chat, token, sourceAttempt: true });
    await post('/compact', { conversationId: chat, token, sourceDispatch: true });
    expect((await post('/compact/transcript', { conversationId: chat, token, messages: [{ role: 'user', text: 'q', files: [] }] })).status).toBe(409);
  });

  it('never offers a cancelled export as a saved summary, which would open a chat without its file', async () => {
    const { chat, sessionId, token } = await pressed();
    const stored = await post('/compact/transcript', { conversationId: chat, token, messages: [{ role: 'user', text: 'q', files: [] }] });
    await post('/compact', { conversationId: chat, cancel: true });
    await expect(resumeFromSavedSummary(sessionId, String(stored.body['handoffId']))).rejects.toThrow(/can no longer be used/);
  });

  it('still asks the running chat for its brief when the compaction is automatic', async () => {
    const { chat } = await pressed();
    await post('/compact', { conversationId: chat, cancel: true });
    const filed = await post('/compact', { conversationId: chat, ticket: true, automatic: true });
    expect(filed.status).toBe(202);
    expect(filed.body.transcript).toBeUndefined();
  });
});
