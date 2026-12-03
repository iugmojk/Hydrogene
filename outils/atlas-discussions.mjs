import { open, readdir } from 'node:fs/promises';
import path from 'node:path';

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu;
const boundedTitle = (value) => typeof value === 'string' ? value.trim().slice(0, 240) : '';

export async function lireIndexCodex(index) {
  const found = new Map();
  let handle;
  try {
    handle = await open(index, 'r');
    for await (const line of handle.readLines()) {
      try {
        const { id, thread_name, updated_at } = JSON.parse(line);
        const title = boundedTitle(thread_name);
        if (uuid.test(id) && title) found.set(id, { id, provider: 'codex', title, updated_at: Date.parse(updated_at) || null });
      } catch { /* Ligne partielle ou ancienne version de l’index. */ }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  } finally {
    await handle?.close();
  }
  return found;
}

export async function lireDiscussionsCodex(home, index) {
  const found = index ? await lireIndexCodex(index) : new Map();
  if (!home) return [...found.values()];
  const files = (await readdir(home)).filter(name => /^state_\d+\.sqlite$/u.test(name));
  const latest = files.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0];
  if (!latest) return [...found.values()];
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(home, latest), { readOnly: true });
  try {
    // On ne sélectionne ni les messages, ni leur aperçu, ni les chemins des journaux.
    const rows = db.prepare('SELECT id, title, updated_at, source FROM threads').all();
    for (const row of rows) {
      if (!uuid.test(row.id)) continue;
      if (row.source?.includes('subagent')) {
        // L’index peut aussi contenir des sous-agents titrés : seuls les fils utilisateur comptent.
        found.delete(row.id);
        continue;
      }
      const title = found.get(row.id)?.title || boundedTitle(row.title) || `Discussion ${row.id.slice(0, 8)}`;
      found.set(row.id, { id: row.id, provider: 'codex', title, updated_at: Number(row.updated_at) * 1000 || null });
    }
    return [...found.values()];
  } finally {
    db.close();
  }
}

async function readClaudeSession(file, id, project) {
  const handle = await open(file, 'r');
  try {
    const { size, mtimeMs } = await handle.stat();
    // Les noms explicites sont en tête de session ou ajoutés au journal lors d’un renommage.
    const head = Buffer.alloc(Math.min(48 * 1024, size));
    const tail = Buffer.alloc(Math.min(96 * 1024, size - head.length));
    await handle.read(head, 0, head.length, 0);
    if (tail.length) await handle.read(tail, 0, tail.length, size - tail.length);
    const text = size === head.length + tail.length ? Buffer.concat([head, tail]).toString('utf8')
      : `${head.toString('utf8')}\n${tail.toString('utf8')}`;
    let title = '';
    for (const line of text.split('\n')) {
      if (!line.includes('"custom-title"') && !line.includes('"ai-title"')) continue;
      try {
        const entry = JSON.parse(line);
        if (entry.type === 'custom-title') title = boundedTitle(entry.customTitle) || title;
        if (entry.type === 'ai-title' && !title) title = boundedTitle(entry.aiTitle);
      } catch { /* Ligne coupée aux limites de la lecture. */ }
    }
    return { id, provider: 'claude', title: title || `${project} · ${id.slice(0, 8)}`, project, updated_at: mtimeMs };
  } finally {
    await handle.close();
  }
}

export async function lireDiscussionsClaude(home) {
  if (!home) return [];
  const projects = path.join(home, 'projects');
  let directories;
  try {
    directories = await readdir(projects, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const candidates = [];
  for (const directory of directories.filter(entry => entry.isDirectory() && !entry.isSymbolicLink())) {
    const folder = path.join(projects, directory.name);
    const entries = await readdir(folder, { withFileTypes: true });
    const project = directory.name.replace(/^[a-z]--dev-/iu, '') || directory.name;
    for (const entry of entries) {
      const id = path.basename(entry.name, '.jsonl');
      if (entry.isFile() && entry.name.endsWith('.jsonl') && uuid.test(id)) {
        candidates.push({ file: path.join(folder, entry.name), id, project });
      }
    }
  }
  const byId = new Map();
  for (let i = 0; i < candidates.length; i += 12) {
    const batch = await Promise.allSettled(candidates.slice(i, i + 12).map(({ file, id, project }) => readClaudeSession(file, id, project)));
    for (const result of batch) {
      if (result.status !== 'fulfilled') continue;
      const item = result.value;
      if ((byId.get(item.id)?.updated_at ?? 0) <= item.updated_at) byId.set(item.id, item);
    }
  }
  return [...byId.values()];
}
