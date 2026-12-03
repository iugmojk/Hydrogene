// Lecture locale des guides du catalogue fourni par le client.
import { lstat, open, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { lireDiscussionsClaude, lireDiscussionsCodex, lireIndexCodex } from './atlas-discussions.mjs';

const NOMS = new Set(['AGENTS.md', 'CLAUDE.md']);
const MAX_GUIDE = 128 * 1024;
const MAX_TOTAL = 8 * 1024 * 1024;

async function lireGuide(root, id, limit) {
  const parts = id.split('/');
  if (!NOMS.has(parts.at(-1)) || parts.some(part => !part || /^\.{1,2}$|[\\:\0]/u.test(part))) {
    throw new Error('Chemin de guide invalide.');
  }
  let file = root;
  for (const part of parts) {
    file = path.join(file, part);
    if ((await lstat(file)).isSymbolicLink()) throw new Error('Lien exclu.');
  }
  if (path.relative(file, await realpath(file))) throw new Error('Chemin redirigé.');
  if (!(await lstat(file)).isFile()) throw new Error('Guide illisible.');

  const handle = await open(file, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > limit) throw new Error('Guide trop volumineux.');
    const buffer = Buffer.alloc(info.size + 1);
    const { bytesRead } = await handle.read(buffer);
    if (bytesRead > info.size) throw new Error('Guide modifié pendant la lecture.');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead));
    return { text, path: file, size: bytesRead };
  } finally {
    await handle.close();
  }
}

export async function lireAtlas(input, { indexDiscussions, codex, claude } = {}) {
  if (input.v !== 1 || !path.isAbsolute(input.root) || !Array.isArray(input.groups)) {
    throw new Error('Catalogue de guides invalide.');
  }
  const root = await realpath(input.root);
  const groups = [];
  let skipped = 0;
  let remaining = MAX_TOTAL;

  for (const { guides: sources, ...group } of input.groups) {
    const guides = [];
    for (const guide of sources) {
      try {
        const { size, ...source } = await lireGuide(root, guide.id, Math.min(MAX_GUIDE, remaining));
        guides.push({ ...guide, ...source });
        remaining -= size;
      } catch {
        skipped++;
      }
    }
    if (guides.length) groups.push({ ...group, guides });
  }
  const [codexResult, claudeResult] = await Promise.allSettled([
    lireDiscussionsCodex(codex, indexDiscussions), lireDiscussionsClaude(claude),
  ]);
  const unavailable = [];
  let codexThreads = [];
  if (codexResult.status === 'fulfilled') codexThreads = codexResult.value;
  else {
    unavailable.push('Codex');
    if (indexDiscussions) {
      try { codexThreads = [...(await lireIndexCodex(indexDiscussions)).values()]; } catch { /* Index indisponible. */ }
    }
  }
  if (claudeResult.status === 'rejected') unavailable.push('Claude Code');
  const discussions = [...codexThreads, ...(claudeResult.status === 'fulfilled' ? claudeResult.value : [])];
  discussions.sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0));
  return { v: 1, groups, skipped, discussions, unavailable };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    let input = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) input += chunk;
    const codex = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    process.stdout.write(JSON.stringify(await lireAtlas(JSON.parse(input), {
      codex,
      claude: process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'),
      indexDiscussions: path.join(codex, 'session_index.jsonl'),
    })));
  } catch {
    console.error('Hydrogène : lecture de l’Atlas impossible.');
    process.exitCode = 1;
  }
}
