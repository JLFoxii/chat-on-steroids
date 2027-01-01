import { markdownFileName, sessionMarkdown, transcriptEntries } from '../../shared/markdown-export.js';
import { providerEntitiesAsMarkdown } from '../../shared/content-reference.js';
import { continuationMarkerOf } from '../../shared/session.js';
import type { InputAttachment } from '../../shared/input.js';
import { logInfo } from '../logger.js';
import { stageInputAttachment } from './input-attachments.js';
import { fullText } from './markdown-export.js';
import { getSession, readEvents } from './store.js';

type Row = { role: 'user' | 'assistant'; text: string };

/** The messages a page read from ChatGPT's own history, without the app's handoff requests. */
function pageRows(value: unknown): Row[] {
  if (!Array.isArray(value)) return [];
  const rows: Row[] = [];
  for (const raw of value as unknown[]) {
    if (!raw || typeof raw !== 'object') continue;
    const { role, text, files } = raw as Record<string, unknown>;
    if ((role !== 'user' && role !== 'assistant') || typeof text !== 'string') continue;
    if (role === 'user' && continuationMarkerOf(text)?.kind === 'HANDOFF') continue;
    const names = Array.isArray(files) ? files.filter((name): name is string => typeof name === 'string') : [];
    const body = [names.length ? `Attached files: ${names.join(', ')}` : '', providerEntitiesAsMarkdown(text)].filter(Boolean).join('\n\n');
    if (body.trim()) rows.push({ role, text: body });
  }
  return rows;
}

/**
 * Writes one chat as the Markdown file its replacement receives.
 *
 * ChatGPT's history is complete even for a chat the app recorded only in part; the recording
 * stands in when the page could not read that history.
 */
export async function stageTranscript(sessionId: string, messages: unknown): Promise<InputAttachment | null> {
  const session = await getSession(sessionId);
  if (!session) return null;
  let rows = pageRows(messages);
  const source = rows.length ? 'ChatGPT history' : 'the app\'s recording';
  if (!rows.length) {
    rows = await Promise.all(transcriptEntries(await readEvents(sessionId)).map(async entry =>
      ({ role: entry.role, text: await fullText(sessionId, entry.stored, entry.html) })));
  }
  if (!rows.length) return null;
  const file = await stageInputAttachment(
    { name: markdownFileName(session.title), bytes: Buffer.from(sessionMarkdown(session.title, rows), 'utf8') },
    // Cleaning up older drafts belongs to the callers that know which are still in use.
    { has: () => true }
  );
  logInfo(`compaction transcript for ${sessionId}: ${rows.length} messages from ${source}, ${file.size} bytes`);
  return file;
}
