#!/usr/bin/env node
// MCP server (stdio) that hands one task to Codex, on the model and effort the person names.
// ChatGPT stays on Instant and pays for one tool call instead of every step of the work.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';

const CODEX = process.env.DELEGUER_CODEX ?? '/opt/homebrew/bin/codex';
const MODELS_CACHE = process.env.DELEGUER_MODELS ?? path.join(homedir(), '.codex/models_cache.json');
// How long one tool call blocks before answering "still running"; each follow-up costs a call.
const WAIT_MS = Number(process.env.DELEGUER_WAIT_MS ?? 45_000);
const JOB_LIMIT_MS = 30 * 60_000;
const MAX_ANSWER = 24_000;

/** The models Codex itself offers this account, with their reasoning levels. */
function models() {
  const { models: rows } = JSON.parse(readFileSync(MODELS_CACHE, 'utf8'));
  return new Map(rows.filter(row => row.visibility !== 'hide')
    .map(row => [row.slug, (row.supported_reasoning_levels ?? []).map(level => level.effort)]));
}

const jobs = new Map();
let nextJob = 1;

function start({ tache, modele, effort = 'low', dossier, ecriture = false }) {
  if (typeof tache !== 'string' || !tache.trim()) throw new Error('tache est vide');
  const offered = models();
  const efforts = offered.get(modele);
  if (!efforts) throw new Error(`modele inconnu : ${modele}. Disponibles : ${[...offered.keys()].join(', ')}`);
  if (!efforts.includes(effort)) throw new Error(`effort ${effort} non proposé par ${modele} : ${efforts.join(', ')}`);
  const cwd = path.resolve(homedir(), String(dossier ?? '.').replace(/^~(?=\/|$)/, homedir()));
  if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`dossier introuvable : ${cwd}`);
  // Codex may write anywhere under its folder: the whole home folder is never what was meant.
  if (ecriture === true && (cwd === homedir() || homedir().startsWith(`${cwd.replace(/\/$/, '')}/`)))
    throw new Error('ecriture demande le dossier précis du projet dans "dossier"');

  const out = mkdtempSync(path.join(tmpdir(), 'deleguer-'));
  const answer = path.join(out, 'reponse.txt');
  // The sandbox is always explicit: the person's own Codex config may grant full access.
  const child = spawn(CODEX, ['exec', '-m', modele, '-c', `model_reasoning_effort=${effort}`, '-c', 'web_search="live"',
    '--sandbox', ecriture === true ? 'workspace-write' : 'read-only', '--skip-git-repo-check', '-C', cwd, '-o', answer, '-'],
  { stdio: ['pipe', 'ignore', 'pipe'] });
  const job = { id: `t${nextJob++}`, modele, effort, child, result: null };
  let errors = '';
  child.stderr.on('data', chunk => { errors = (errors + chunk).slice(-2000); });
  child.stdin.on('error', () => {});
  child.stdin.end(tache);
  const limit = setTimeout(() => child.kill('SIGTERM'), JOB_LIMIT_MS);
  const { promise, resolve } = Promise.withResolvers();
  job.done = promise;
  const finish = failure => {
    if (job.result) return;
    clearTimeout(limit);
    let text = '';
    try { text = readFileSync(answer, 'utf8').trim(); } catch { /* Codex wrote no answer. */ }
    rmSync(out, { recursive: true, force: true });
    job.result = failure || !text
      ? { isError: true, text: `Codex a échoué (${failure || 'aucune réponse'}).\n${errors.trim()}` }
      : { isError: false, text: text.length > MAX_ANSWER ? `${text.slice(0, MAX_ANSWER)}\n[réponse tronquée]` : text };
    resolve();
  };
  child.on('error', error => finish(error.message));
  child.on('close', (code, signal) => finish(code === 0 ? '' : signal ?? `code ${code}`));
  jobs.set(job.id, job);
  return job;
}

async function wait(job) {
  const { promise: patience, resolve: giveUp } = Promise.withResolvers();
  const timer = setTimeout(giveUp, WAIT_MS);
  await Promise.race([job.done, patience]);
  clearTimeout(timer);
  if (!job.result) return { isError: false, text: `En cours (${job.modele}, ${job.effort}). Appelle resultat avec id="${job.id}".` };
  jobs.delete(job.id);
  return job.result;
}

function tools() {
  let catalog = 'indisponible (lance Codex une fois)';
  try { catalog = [...models()].map(([slug, efforts]) => `${slug} (${efforts.join('/')})`).join(', '); } catch { /* Reported by the call. */ }
  return [{
    name: 'deleguer',
    description: 'Confie une tâche difficile à un agent Codex sur le Mac. À utiliser seulement quand la personne le demande ou nomme un modèle. ' +
      'Utilise exactement le modèle et l\'effort qu\'elle indique. L\'agent ne voit pas cette conversation : mets dans "tache" tout le contexte, ' +
      `les chemins et le résultat attendu. Modèles : ${catalog}.`,
    inputSchema: {
      type: 'object',
      properties: {
        tache: { type: 'string', description: 'La tâche complète, autonome.' },
        modele: { type: 'string', description: 'Identifiant exact du modèle Codex.' },
        effort: { type: 'string', description: 'Niveau de raisonnement ; "low" par défaut.' },
        dossier: { type: 'string', description: 'Dossier de travail ; le dossier personnel par défaut.' },
        ecriture: { type: 'boolean', description: 'true seulement si la personne demande de modifier des fichiers du dossier.' }
      },
      required: ['tache', 'modele']
    }
  }, {
    name: 'resultat',
    description: 'Attend la réponse d\'une tâche déléguée encore en cours.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    annotations: { readOnlyHint: true }
  }];
}

async function call(name, args) {
  if (name === 'deleguer') return wait(start(args));
  if (name === 'resultat') {
    const job = jobs.get(args.id);
    if (!job) throw new Error(`tâche inconnue : ${args.id}`);
    return wait(job);
  }
  throw new Error(`outil inconnu : ${name}`);
}

function send(message) { process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`); }

const input = createInterface({ input: process.stdin });
input.on('line', async line => {
  let request;
  try { request = JSON.parse(line); } catch { return; }
  const { id, method, params } = request;
  if (id === undefined) return;
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'deleguer', version: '1.0.0' } } });
  } else if (method === 'ping') send({ id, result: {} });
  else if (method === 'tools/list') send({ id, result: { tools: tools() } });
  else if (method === 'tools/call') {
    try {
      const { isError, text } = await call(params?.name, params?.arguments ?? {});
      send({ id, result: { content: [{ type: 'text', text }], isError } });
    } catch (error) {
      send({ id, result: { content: [{ type: 'text', text: error.message }], isError: true } });
    }
  } else send({ id, error: { code: -32601, message: 'Method not found' } });
});
input.on('close', () => {
  for (const job of jobs.values()) job.child.kill('SIGTERM');
  process.exit(0);
});
