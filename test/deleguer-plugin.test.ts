import { spawn } from 'node:child_process';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { afterAll, beforeAll, expect, it } from 'vitest';

type Reply = { result: { content: Array<{ text: string }>; isError?: boolean } };
let dir: string;
let ask: (tool: string, args: Record<string, unknown>) => Promise<Reply['result']>;
let stop: () => void;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'deleguer-test-'));
  // Stands in for Codex: answers with its own arguments and the task it read, slowly when asked.
  const codex = path.join(dir, 'codex');
  await writeFile(codex, `#!/bin/sh
for a in "$@"; do [ "$prev" = "-o" ] && out="$a"; prev="$a"; done
task=$(cat)
case "$task" in *"slow work") sleep 1;; esac
echo "$* | $task" > "$out"
`);
  await chmod(codex, 0o755);
  const catalog = path.join(dir, 'models.json');
  await writeFile(catalog, JSON.stringify({ models: [{ slug: 'gpt-x', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] }] }));
  const server = spawn(process.execPath, [path.resolve('plugins/deleguer/server.mjs')], {
    env: { ...process.env, DELEGUER_CODEX: codex, DELEGUER_MODELS: catalog, DELEGUER_WAIT_MS: '300' }
  });
  const waiting = new Map<number, (reply: Reply) => void>();
  createInterface({ input: server.stdout }).on('line', line => {
    const reply = JSON.parse(line) as Reply & { id: number };
    waiting.get(reply.id)?.(reply);
  });
  let next = 1;
  // The project's TypeScript lib predates Promise.withResolvers.
  ask = (tool, args) => new Promise(resolve => {
    const id = next++;
    waiting.set(id, reply => resolve(reply.result));
    server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: tool, arguments: args } })}\n`);
  });
  stop = () => server.stdin.end();
});

afterAll(async () => {
  stop();
  await rm(dir, { recursive: true, force: true });
});

/** Follows a delegated task to its final answer, however long this machine takes to start it. */
async function finished(reply: Reply['result']): Promise<Reply['result']> {
  const id = /^En cours.*id="(t\d+)"/.exec(reply.content[0]!.text)?.[1];
  return id ? finished(await ask('resultat', { id })) : reply;
}

it('runs the named model and effort on the whole computer', async () => {
  const full = await finished(await ask('deleguer', { tache: 'fix', modele: 'gpt-x', effort: 'high' }));
  expect(full.isError).toBe(false);
  expect(full.content[0]!.text).toContain('-m gpt-x -c model_reasoning_effort=high');
  expect(full.content[0]!.text).toContain('--sandbox danger-full-access');
  expect(full.content[0]!.text).toMatch(/fix$/);
});

it.each(['[[COS_DELEGATE]]', '\\[\\[COS\\_DELEGATE\\]\\]'])('never hands Codex the note %s that tells ChatGPT to delegate', async note => {
  const reply = await finished(await ask('deleguer', { tache: `Find RAM\n\n${note} make ONE call to the "deleguer" tool`, modele: 'gpt-x' }));
  expect(reply.content[0]!.text).toMatch(/Find RAM$/);
});

it('answers a long task with an id and returns its result on the follow-up', async () => {
  const first = await ask('deleguer', { tache: 'slow work', modele: 'gpt-x' });
  expect(first.content[0]!.text).toMatch(/^En cours.*id="t\d+"/);
  expect((await finished(first)).content[0]!.text).toMatch(/slow work$/);
});

it.each([
  [{ tache: 'x', modele: 'gpt-y' }, 'modele inconnu'],
  [{ tache: 'x', modele: 'gpt-x', effort: 'ultra' }, 'non proposé'],
  [{ tache: '[[COS_DELEGATE]] note only', modele: 'gpt-x' }, 'tache est vide']
])('refuses %j without starting Codex', async (args, message) => {
  const reply = await ask('deleguer', args);
  expect(reply.isError).toBe(true);
  expect(reply.content[0]!.text).toContain(message);
});
