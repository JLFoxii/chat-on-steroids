import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pluginManager } from './plugins/manager.js';

export type DelegationModel = { id: string; efforts: string[] };
let cached: { mtimeMs: number; models: DelegationModel[] } | null = null;

/** The Codex models the page may delegate to, or null while the `deleguer` plugin is missing or off. */
export function delegationModels(file = path.join(homedir(), '.codex/models_cache.json')): DelegationModel[] | null {
  if (!pluginManager.tools().some(tool => tool.name === 'deleguer')) return null;
  try {
    const { mtimeMs } = statSync(file);
    if (cached?.mtimeMs !== mtimeMs) {
      const { models } = JSON.parse(readFileSync(file, 'utf8')) as {
        models: Array<{ slug: string; visibility?: string; supported_reasoning_levels?: Array<{ effort: string }> }> };
      cached = { mtimeMs, models: models.filter(row => row.visibility !== 'hide')
        .map(row => ({ id: row.slug, efforts: (row.supported_reasoning_levels ?? []).map(level => level.effort) }))
        .filter(row => row.efforts.length > 0) };
    }
    return cached.models;
  } catch {
    // Codex was never run here, or is rewriting its catalog; the next poll reads it again.
    return null;
  }
}
