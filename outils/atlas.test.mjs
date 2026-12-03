import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { lireAtlas } from './atlas.mjs';

test('Atlas : lecture UTF-8 bornée, chemins redirigés et noms non autorisés ignorés', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'hydrogene-atlas-'));
  const outside = await mkdtemp(path.join(os.tmpdir(), 'hydrogene-externe-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });
  await writeFile(path.join(root, 'AGENTS.md'), '\uFEFF# Décisions\n');
  await writeFile(path.join(root, 'CLAUDE.md'), Buffer.alloc(128 * 1024 + 1));
  await writeFile(path.join(outside, 'AGENTS.md'), 'hors du coffre');
  await symlink(outside, path.join(root, 'ailleurs'), process.platform === 'win32' ? 'junction' : 'dir');
  const guides = ['AGENTS.md', 'CLAUDE.md', 'ailleurs/AGENTS.md', '../AGENTS.md', 'README.md'].map(id => ({ id }));
  const atlas = await lireAtlas({ v: 1, root, groups: [{ id: '.', guides }] });
  assert.equal(atlas.skipped, 4);
  assert.equal(atlas.groups[0].guides.length, 1);
  assert.equal(atlas.groups[0].guides[0].text, '# Décisions\n');
});

test('Atlas : titres Codex dédoublonnés, sans message ni champ libre', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'hydrogene-discussions-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const indexDiscussions = path.join(root, 'index.jsonl');
  const id = '12345678-1234-1234-1234-123456789012';
  const updated_at = '2026-11-23T08:15:00Z';
  await writeFile(indexDiscussions, [
    JSON.stringify({ id, thread_name: 'Ancien nom' }),
    JSON.stringify({ id, thread_name: 'Titre récent', updated_at, message: 'Privé' }),
    '{',
  ].join('\n'));
  const { discussions } = await lireAtlas({ v: 1, root, groups: [] }, { indexDiscussions });
  assert.deepEqual(discussions, [{ id, provider: 'codex', title: 'Titre récent', updated_at: Date.parse(updated_at) }]);
});

test('Atlas : Claude Code conserve les titres de session et ignore les messages', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'hydrogene-claude-atlas-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'projects', 'C--dev-Exemple');
  const id = '12345678-1234-1234-1234-123456789012';
  await mkdir(project, { recursive: true });
  await writeFile(path.join(project, `${id}.jsonl`), [
    JSON.stringify({ type: 'user', message: { content: 'texte privé' } }),
    JSON.stringify({ type: 'custom-title', customTitle: 'Guide visuel' }),
  ].join('\n'));
  const { discussions } = await lireAtlas({ v: 1, root, groups: [] }, { claude: root });
  assert.equal(discussions.length, 1);
  assert.deepEqual(discussions[0], { id, provider: 'claude', title: 'Guide visuel', project: 'Exemple', updated_at: discussions[0].updated_at });
});
