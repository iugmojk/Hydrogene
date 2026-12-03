import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { cheminAuto, dossierEvenements, followClaude } from './claude-suivi.mjs';
import { lireAppelsClaude, lireJsonl, reduireAppel } from './suivi-claude.mjs';

const t0 = Date.parse('2026-11-19T10:00:00Z');
const frames = [
  { type: 'system', subtype: 'init', session_id: 'sess-1', model: 'claude-opus-5-5' },
  { type: 'assistant', session_id: 'sess-1', parent_tool_use_id: null, message: { model: 'claude-opus-5-5', content: [
    { type: 'tool_use', id: 'a', name: 'Agent', input: { subagent_type: 'relecteur', model: 'sonnet', prompt: 'TEXTE_PRIVE' } },
    { type: 'tool_use', id: 'b', name: 'Agent', input: { subagent_type: 'Explore', prompt: 'TEXTE_PRIVE' } },
  ] } },
  { type: 'assistant', session_id: 'sess-1', parent_tool_use_id: 'a', message: { model: 'claude-sonnet-5-5', content: [
    { type: 'tool_use', id: 'c', name: 'Agent', input: { subagent_type: 'recherche' } },
  ] } },
  { type: 'user', session_id: 'sess-1', tool_use_result: { status: 'completed' }, message: { content: [{ type: 'tool_result', tool_use_id: 'c' }] } },
  { type: 'user', session_id: 'sess-1', message: { content: [{ type: 'tool_result', tool_use_id: 'b', is_error: true, content: 'TEXTE_PRIVE' }] } },
];

async function evenements(liste, { fin = true, codexThread = 'thread-gpt-1' } = {}) {
  const sortie = [];
  let pas = 0;
  const lignes = liste.map((f) => JSON.stringify(f));
  if (fin) lignes.push(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'TEXTE_PRIVE' }));
  await followClaude(Readable.from(lignes.map((l) => `${l}\n`)), () => {}, {
    emit: (e) => sortie.push(e), now: () => new Date(t0 + 1000 * pas++), codexThread,
  });
  return sortie;
}

test('arbre : filiation sur deux niveaux, parallélisme, états finaux, modèles', async () => {
  const appel = reduireAppel(await evenements(frames), { maintenant: new Date(t0 + 60000), id: 'x' });
  assert.equal(appel.codexThread, 'thread-gpt-1');
  assert.equal(appel.session, 'sess-1');
  assert.equal(appel.etat, 'completed');
  assert.equal(appel.actifsMax, 3);
  const parNumero = Object.fromEntries(appel.agents.map((a) => [a.agent, a]));
  assert.equal(parNumero[0].model, 'claude-opus-5-5');
  assert.deepEqual([parNumero[1].type, parNumero[1].parent, parNumero[1].depth, parNumero[1].requestedModel], ['relecteur', 0, 1, 'sonnet']);
  assert.equal(parNumero[1].model, 'claude-sonnet-5-5');
  assert.deepEqual([parNumero[3].type, parNumero[3].parent, parNumero[3].depth, parNumero[3].state], ['recherche', 1, 2, 'completed']);
  assert.equal(parNumero[2].state, 'failed');
  assert.equal(parNumero[1].state, 'unknown');
  assert.ok(parNumero[2].fin);
  assert.equal(JSON.stringify(appel).includes('TEXTE_PRIVE'), false);
});

test('appel en cours puis silencieux quand le relais ne donne plus de nouvelles', async () => {
  const evts = (await evenements(frames.slice(0, 2), { fin: false })).filter((e) => e.state === 'running');
  const enCours = reduireAppel(evts, { maintenant: new Date(t0 + 60000) });
  assert.equal(enCours.etat, 'running');
  assert.equal(enCours.actifs, 2);
  const muet = reduireAppel(evts, { maintenant: new Date(t0 + 3600000) });
  assert.equal(muet.etat, 'silencieux');
  assert.equal(muet.actifs, 0);
  assert.ok(muet.agents.every((a) => a.state === 'unknown'));
  const altere = reduireAppel([{ v: 1, agent: 1, ts: new Date(t0).toISOString(), tools: '<img>', type: '<script>' }], { maintenant: new Date(t0) });
  assert.equal(altere.agents[0].tools, undefined);
  assert.equal(altere.agents[0].type, undefined);
});

test('champs hors liste blanche ignorés, lignes partielles tolérées', () => {
  const lignes = lireJsonl('{"v":1,"agent":0,"state":"running","ts":"2026-11-19T10:00:00Z","prompt":"TEXTE_PRIVE"}\n{"v":1,"agent":1,"sta');
  assert.equal(lignes.length, 1);
  const appel = reduireAppel(lignes, { maintenant: new Date(t0) });
  assert.equal(JSON.stringify(appel).includes('TEXTE_PRIVE'), false);
});

test('dossier : appels récents seulement, du plus récent au plus ancien', async () => {
  const dossier = mkdtempSync(join(tmpdir(), 'hydrogene-evts-'));
  try {
    const env = { HYDROGENE_EVENEMENTS: dossier };
    assert.equal(dossierEvenements(env), dossier);
    const ancien = cheminAuto(new Date(t0 - 86400000 * 3), 1, env);
    const recent = cheminAuto(new Date(t0), 2, env);
    assert.match(recent, /20261119T100000-2\.jsonl$/);
    const texte = (await evenements(frames)).map((e) => JSON.stringify(e)).join('\n');
    writeFileSync(ancien, texte);
    writeFileSync(recent, texte);
    writeFileSync(join(dossier, 'vide.jsonl'), '');
    utimesSync(ancien, new Date(t0 - 86400000 * 3), new Date(t0 - 86400000 * 3));
    utimesSync(recent, new Date(t0), new Date(t0));
    const appels = lireAppelsClaude({ dossier, maintenant: new Date(t0 + 60000) });
    assert.deepEqual(appels.map((a) => a.id), ['20261119T100000-2']);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});
