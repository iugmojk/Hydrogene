import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { AUTRES, agreger, actualiser, chargerCache, cheminCompte, chemins, compteCodex, compteDepuisReponse, jourLocal, projet, resume, statistiques } from './jetons.mjs';
import { coutClaude, coutCodex } from './tarifs.mjs';

const PRIVE = 'TEXTE_PRIVE';
const racine = mkdtempSync(join(tmpdir(), 'hydrogene-jetons-'));
after(() => rmSync(racine, { recursive: true, force: true }));

const t0 = new Date(2026, 10, 20, 10, 0, 0).getTime();
const iso = (minutes) => new Date(t0 + minutes * 60000).toISOString();

const assistant = (minutes, { id = 'msg_1', req = 'req_1', model = 'claude-opus-5-5', usage = {}, sidechain = false, cwd = 'C:\\dev\\ProjectH' } = {}) => JSON.stringify({
  type: 'assistant', timestamp: iso(minutes), sessionId: 'sess-a', requestId: req, isSidechain: sidechain, cwd, uuid: `u-${id}`,
  message: { id, model, content: [{ type: 'text', text: PRIVE }],
    usage: { input_tokens: 10, cache_creation_input_tokens: 1000, cache_read_input_tokens: 5000, output_tokens: 200,
      cache_creation: { ephemeral_1h_input_tokens: 1000, ephemeral_5m_input_tokens: 0 }, output_tokens_details: { thinking_tokens: 50 }, ...usage } },
});
const codex = (minutes, type, payload) => JSON.stringify({ timestamp: iso(minutes), ordinal: 0, type, payload });
const meta = (minutes, extra = {}) => codex(minutes, 'session_meta', { id: 'thr-1', cwd: 'C:\\dev\\worktrees\\ProjectT\\essai', base_instructions: PRIVE, thread_source: 'user', ...extra });
const ctxTour = (minutes, model) => codex(minutes, 'turn_context', { model, effort: 'medium', cwd: PRIVE });
const record = (minutes, rid, usage) => codex(minutes, 'token_usage_record', { thread_id: 'thr-1', session_id: 'thr-1', response_id: rid, usage });
const compte = (minutes, total, last) => codex(minutes, 'event_msg', { type: 'token_count', info: { total_token_usage: total, last_token_usage: last } });
const u = (input, cached, output, reasoning = 0) => ({ input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: reasoning, total_tokens: input + output });

function ecosysteme(nom) {
  const base = join(racine, nom);
  const claude = join(base, 'claude'); const sessions = join(base, 'codex', 'sessions'); const archives = join(base, 'codex', 'archived_sessions');
  for (const d of [join(claude, 'C--dev-ProjectH', 'sess-a', 'subagents'), sessions, archives]) mkdirSync(d, { recursive: true });
  const env = { HYDROGENE_JETONS: join(base, 'cache.json'), HYDROGENE_CLAUDE_PROJETS: claude,
    HYDROGENE_CODEX_SESSIONS: `${sessions};${archives}`, HYDROGENE_RACINE: 'C:\\dev' };
  return { base, claude, sessions, archives, env };
}

describe('projet', () => {
  test('premier dossier sous la racine, worktrees ramenés au projet, sinon « Autres dossiers »', () => {
    assert.equal(projet('C:\\dev\\ProjectH\\agent', 'C:\\dev'), 'ProjectH');
    assert.equal(projet('c:/dev/worktrees/ProjectT/lot-3', 'C:\\dev'), 'ProjectT');
    assert.equal(projet('\\\\?\\C:\\dev\\ProjectK', 'C:\\dev'), 'ProjectK');
    assert.equal(projet('C:\\Users\\ExampleUser\\Downloads', 'C:\\dev'), AUTRES);
    assert.equal(projet('C:\\outside\\x', 'C:\\dev'), AUTRES);
    assert.equal(projet(undefined, 'C:\\dev'), null);
  });
});

describe('tarifs', () => {
  test('Claude : écritures 5 min et 1 h, lecture, mode rapide, recherche Web', () => {
    const usage = { input: 1e6, cacheWrite5m: 1e6, cacheWrite1h: 1e6, cacheRead: 1e6, output: 1e6, fast: false, webSearches: 0 };
    assert.equal(coutClaude('claude-opus-5-5', usage), 4 + 5 + 8 + 0.2 + 20);
    assert.equal(coutClaude('claude-opus-5-5', { ...usage, fast: true }), 2 * 37.2);
    assert.equal(coutClaude('claude-sonnet-5-5', { ...usage, cacheWrite5m: 0, cacheWrite1h: 0, webSearches: 100 }), 2 + 0.1 + 10 + 1);
    assert.equal(coutClaude('modele-inconnu', usage), null);
    // Variante datée reconnue ; un modèle plus récent reste sans tarif plutôt qu'une grille périmée.
    assert.equal(coutClaude('claude-opus-5-5-20261101', usage), 37.2);
    assert.equal(coutClaude('claude-opus-5-6', usage), null);
  });
  test('Haiku 5.5 et Codex : grille « long contexte » au-delà du seuil', () => {
    const petit = coutClaude('claude-haiku-5-5', { input: 50_000, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0 });
    const grand = coutClaude('claude-haiku-5-5', { input: 200_000, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0 });
    assert.ok(Math.abs(petit - 0.005) < 1e-12 && Math.abs(grand - 0.1) < 1e-12);
    assert.equal(coutCodex('gpt-6.2-sol', { input: 1e5, cacheRead: 1e5, cacheWrite: 0, output: 1e5 }), (2e5 + 1e4 + 1e6) / 1e6);
    assert.equal(coutCodex('gpt-6.2-sol', { input: 3e5, cacheRead: 0, cacheWrite: 0, output: 0 }), 1.2);
    assert.equal(coutCodex('gpt-reserve', { input: 1, cacheRead: 0, cacheWrite: 0, output: 0 }), null);
  });
});

describe('statistiques', () => {
  const e = ecosysteme('complet');
  const principal = join(e.claude, 'C--dev-ProjectH', 'sess-a.jsonl');
  // Trois lignes du même message (un bloc de contenu par ligne) : une seule réponse comptée.
  writeFileSync(principal, [
    assistant(0, { usage: { output_tokens: 20 } }), assistant(0), assistant(0),
    JSON.stringify({ type: 'user', timestamp: iso(1), message: { content: PRIVE } }),
    assistant(5, { id: 'msg_2', req: 'req_2', model: '<synthetic>' }),
    assistant(6, { id: 'msg_3', req: 'req_3', model: 'claude-sonnet-5-5', usage: { speed: 'fast' } }),
  ].join('\n') + '\n');
  writeFileSync(join(e.claude, 'C--dev-ProjectH', 'sess-a', 'subagents', 'agent-x.jsonl'),
    `${assistant(7, { id: 'msg_4', req: 'req_4', model: 'claude-haiku-5-5', sidechain: true })}\n`);
  // Codex, nouveau format : les enregistrements priment sur les événements token_count du même fil.
  const rollout = join(e.sessions, 'rollout-1.jsonl');
  writeFileSync(rollout, [meta(0), ctxTour(0, 'gpt-6.2-sol'), compte(1, u(1000, 0, 10), u(1000, 0, 10)),
    record(1, 'resp_1', u(1000, 400, 10, 4)), ctxTour(2, 'gpt-reserve'), record(3, 'resp_2', u(500, 0, 5))].join('\n') + '\n');
  // Ancien format : écarts du cumul, événement répété ignoré, sous-agent repéré.
  writeFileSync(join(e.sessions, 'rollout-ancien.jsonl'), [
    meta(-1440, { id: 'thr-2', cwd: 'C:\\dev\\ProjectK', thread_source: 'subagent' }), ctxTour(-1440, 'gpt-5.5'),
    compte(-1439, u(100, 0, 10), u(100, 0, 10)), compte(-1439, u(100, 0, 10), u(100, 0, 10)), compte(-1438, u(250, 50, 30), u(150, 50, 20)),
  ].join('\n') + '\n');

  test('jours, modèles, projets, heures et coûts, sans aucun texte ni chemin', () => {
    const stats = statistiques(e.env, new Date(t0 + 3600000));
    const aujourdhui = jourLocal(t0);
    const claude = stats.days.find((d) => d.agent === 'claude' && d.date === aujourdhui);
    assert.deepEqual({ requests: claude.requests, sessions: claude.sessions, subagentRequests: claude.subagentRequests },
      { requests: 3, sessions: 1, subagentRequests: 1 });
    assert.equal(claude.output, 600);
    assert.equal(claude.total, 3 * 6210);
    const opus = stats.models.find((m) => m.model === 'claude-opus-5-5');
    assert.equal(opus.requests, 1);
    assert.ok(Math.abs(opus.cost - (10 * 4 + 1000 * 8 + 5000 * 0.2 + 200 * 20) / 1e6) < 1e-4);
    const sonnet = stats.models.find((m) => m.model === 'claude-sonnet-5-5');
    assert.ok(Math.abs(sonnet.cost - 2 * (10 * 2 + 1000 * 4 + 5000 * 0.1 + 200 * 10) / 1e6) < 1e-4);

    const codexJour = stats.days.find((d) => d.agent === 'codex' && d.date === aujourdhui);
    assert.deepEqual({ requests: codexJour.requests, input: codexJour.input, cacheRead: codexJour.cacheRead, output: codexJour.output, reasoning: codexJour.reasoning },
      { requests: 2, input: 1100, cacheRead: 400, output: 15, reasoning: 4 });
    assert.equal(codexJour.unpricedTokens, 505);
    assert.deepEqual(stats.unpriced, ['gpt-reserve']);
    const ancien = stats.days.find((d) => d.agent === 'codex' && d.date === jourLocal(t0 - 86400000));
    assert.deepEqual({ requests: ancien.requests, input: ancien.input, cacheRead: ancien.cacheRead, output: ancien.output, sub: ancien.subagentRequests },
      { requests: 2, input: 200, cacheRead: 50, output: 30, sub: 2 });

    assert.deepEqual(stats.projects.filter((p) => p.agent === 'codex').map((p) => p.project).sort(), ['ProjectK', 'ProjectT']);
    assert.ok(stats.projects.some((p) => p.agent === 'claude' && p.project === 'ProjectH'));
    assert.equal(stats.hours.find((h) => h.agent === 'claude').hour, new Date(t0).getHours());
    assert.equal(stats.sources.codex.first, jourLocal(t0 - 86400000));

    const sortie = JSON.stringify(stats) + JSON.stringify(chargerCache(e.env.HYDROGENE_JETONS));
    assert.ok(!sortie.includes(PRIVE) && !sortie.includes('C:\\\\dev'));
    // Le cache est indexé par empreinte : aucun chemin de journal (ni nom de dossier) n'y figure.
    assert.ok(!sortie.includes('sess-a.jsonl') && !sortie.includes('C--dev-ProjectH') && !sortie.includes('rollout-'));
    assert.match(resume(stats, new Date(t0)), /Claude Code : .* jetons/);
  });

  test('incrémental : seule la fin ajoutée est relue ; un journal effacé ou archivé ne change rien', () => {
    const ch = { claude: [e.claude], codex: [e.sessions, e.archives], racine: 'C:\\dev' };
    const cache = chargerCache(e.env.HYDROGENE_JETONS);
    assert.equal(actualiser(cache, ch), 0);
    appendFileSync(principal, `${assistant(30, { id: 'msg_9', req: 'req_9' })}\n${assistant(31, { id: 'msg_10', req: 'req_10' }).slice(0, 40)}`);
    assert.equal(actualiser(cache, ch), 1);
    const avant = agreger(cache).sources.claude.requests;
    assert.equal(avant, 4); // la ligne inachevée attend la suite

    rmSync(principal);
    renameSync(join(e.sessions, 'rollout-1.jsonl'), join(e.archives, 'rollout-1.jsonl'));
    actualiser(cache, ch);
    const apres = agreger(cache);
    assert.equal(apres.sources.claude.requests, 4);
    assert.equal(apres.sources.claude.archived, 1);
    assert.equal(apres.days.filter((d) => d.agent === 'codex').reduce((s, d) => s + d.requests, 0), 4);
  });
});

describe('rattachements des jetons', () => {
  const cibles = (env, directories, sessions = {}) => ({ ...env, HYDROGENE_JETONS_RATTACHEMENTS: JSON.stringify({ directories, sessions }) });
  const projets = (env, agent) => statistiques(env, new Date(t0)).projects
    .filter((p) => p.agent === agent).map((p) => [p.project, p.requests]).sort();

  test('préfixes absolus par segment, priorité au plus précis et sémantique Windows ou POSIX', () => {
    const e = ecosysteme('prefixes');
    const dossiers = ['c:/externe/PRIVE/lot', '\\\\?\\C:\\externe\\prive\\lot\\..\\équipe',
      'C:\\externe\\privete', '/srv/essais/partage', '/srv/Essais/partage', '/srv/essais2', '/srv/essais', '\\\\serveur\\partage\\équipe'];
    writeFileSync(join(e.claude, 'sess-a.jsonl'), `${dossiers.map((cwd, i) => assistant(i, { cwd, id: `m-${i}` })).join('\n')}\n`);
    const env = cibles(e.env, {
      'C:\\Externe\\PRIVE\\': 'ProjectG', 'C:\\externe\\prive\\équipe': 'ProjectT',
      '/srv/essais': 'ProjectH', '/srv/essais/partage/': 'ProjectC', 'srv/essais2': 'Invalide',
      '\\\\?\\UNC\\Serveur\\Partage': 'ProjectK',
    });
    assert.deepEqual(projets(env, 'claude'), [[AUTRES, 3], ['ProjectC', 1], ['ProjectG', 1], ['ProjectH', 1], ['ProjectK', 1], ['ProjectT', 1]]);
    const cache = JSON.stringify(chargerCache(env.HYDROGENE_JETONS));
    assert.ok(!cache.includes('prive') && !cache.includes('/srv') && !cache.includes('serveur') && !cache.includes(PRIVE));
    assert.equal(actualiser(chargerCache(env.HYDROGENE_JETONS), chemins(env)), 0);
  });

  test('migration du cache, priorités et dérogations réversibles sur les sessions disparues', () => {
    const e = ecosysteme('migration');
    const claude = join(e.claude, 'sess-a.jsonl');
    const codex = join(e.sessions, 'rollout.jsonl');
    writeFileSync(claude, `${assistant(0, { cwd: 'C:\\externe\\ProjectZeta' })}\n`);
    writeFileSync(codex, `${[meta(0, { cwd: 'C:\\externe\\ProjectZeta' }), ctxTour(0, 'gpt-6.2-sol'), record(1, 'r-1', u(100, 0, 10))].join('\n')}\n`);
    assert.deepEqual(projets(e.env, 'codex'), [[AUTRES, 1]]);
    const dossier = { 'C:\\externe': 'ProjectG' };
    const avecDossiers = cibles(e.env, dossier);
    const avecSessions = cibles(e.env, dossier, { 'claude:sess-a': 'ProjectT', 'codex:thr-1': 'ProjectH' });
    assert.deepEqual(projets(avecSessions, 'claude'), [['ProjectT', 1]]);
    assert.deepEqual(projets(avecSessions, 'codex'), [['ProjectH', 1]]);
    assert.equal(actualiser(chargerCache(e.env.HYDROGENE_JETONS), chemins(avecDossiers)), 0);
    assert.deepEqual(projets(e.env, 'codex'), [[AUTRES, 1]]);
    assert.equal(actualiser(chargerCache(e.env.HYDROGENE_JETONS), chemins(avecDossiers)), 0);
    const renomme = cibles(e.env, { 'c:/externe/': 'ProjectC' });
    assert.equal(actualiser(chargerCache(e.env.HYDROGENE_JETONS), chemins(renomme)), 0);
    assert.deepEqual(projets(renomme, 'codex'), [['ProjectC', 1]]);
    rmSync(claude);
    rmSync(codex);
    assert.deepEqual(projets(avecSessions, 'codex'), [['ProjectH', 1]]);
    assert.deepEqual(projets(avecDossiers, 'claude'), [['ProjectG', 1]]);
    assert.deepEqual(projets(cibles(e.env, {}, { 'codex:thr-1': 'ProjectK' }), 'codex'), [['ProjectK', 1]]);
    assert.deepEqual(projets(e.env, 'claude'), [[AUTRES, 1]]);
    assert.deepEqual(projets(cibles(e.env, { 'C:\\externe\\ProjectZeta': 'ProjectK' }), 'claude'), [[AUTRES, 1]]);
  });

  test('règles modifiées et nouvelles lignes vues par une exécution sans règles', () => {
    const e = ecosysteme('mise-a-jour');
    const fichier = join(e.sessions, 'rollout.jsonl');
    writeFileSync(fichier, `${[meta(0, { cwd: 'C:\\externe\\ProjectZeta' }), ctxTour(0, 'gpt-6.2-sol'), record(1, 'r-1', u(100, 0, 10))].join('\n')}\n`);
    const dossier = { 'C:\\externe': 'ProjectG' };
    const avecDossiers = cibles(e.env, dossier);
    assert.deepEqual(projets(avecDossiers, 'codex'), [['ProjectG', 1]]);
    appendFileSync(fichier, `${record(2, 'r-2', u(120, 0, 10))}\n`);
    assert.deepEqual(projets(e.env, 'codex'), [[AUTRES, 2]]);
    assert.deepEqual(projets(avecDossiers, 'codex'), [['ProjectG', 2]]);

    const plusPrecis = cibles(e.env, { ...dossier, 'C:\\externe\\ProjectZeta': 'ProjectT' });
    assert.deepEqual(projets(plusPrecis, 'codex'), [['ProjectT', 2]]);
    assert.deepEqual(projets(avecDossiers, 'codex'), [['ProjectG', 2]]);
    assert.deepEqual(projets(cibles(e.env, { 'C:\\ailleurs': 'ProjectC' }), 'codex'), [[AUTRES, 2]]);
  });

  test('une règle sur la racine ne prend que ce qui tombe hors des projets', () => {
    const e = ecosysteme('racine');
    const dossiers = ['C:\\dev', 'C:\\dev\\ProjectK\\ext', 'C:\\dev\\ProjectK\\ext\\lot', 'C:\\Users\\ExampleUser\\Documents'];
    writeFileSync(join(e.claude, 'sess-a.jsonl'), `${dossiers.map((cwd, i) => assistant(i, { cwd, id: `m-${i}` })).join('\n')}\n`);
    const env = cibles(e.env, { 'C:\\dev': 'Workspace', 'C:\\dev\\ProjectK\\ext\\lot': 'ProjectT', 'C:\\Users\\ExampleUser': 'Appareils' });
    assert.deepEqual(projets(env, 'claude'), [['Appareils', 1], ['ProjectK', 1], ['ProjectT', 1], ['Workspace', 1]]);
  });

  test('prend le rattachement du fil archivé sans compter une seconde fois ses jetons', () => {
    const e = ecosysteme('migration-archive');
    const nom = 'rollout.jsonl';
    const fichier = join(e.sessions, nom);
    writeFileSync(fichier, `${[meta(0, { cwd: 'C:\\externe\\ProjectZeta' }), ctxTour(0, 'gpt-6.2-sol'), record(1, 'r-1', u(100, 0, 10))].join('\n')}\n`);
    const avant = statistiques(e.env, new Date(t0));
    renameSync(fichier, join(e.archives, nom));
    const apres = statistiques(cibles(e.env, { 'C:\\externe': 'ProjectG' }), new Date(t0));
    assert.deepEqual(apres.projects.map((p) => [p.project, p.total]), [['ProjectG', 110]]);
    assert.deepEqual(apres.days, avant.days);
    assert.deepEqual(apres.models, avant.models);
    assert.deepEqual(apres.hours, avant.hours);
  });
});

describe('Codex : fils compressés, sous-agents et reprises', () => {
  test('lit les .jsonl.zst, compte une fois l’historique rejoué par un fork, ignore le saut du cumul', async () => {
    const { zstdCompressSync } = await import('node:zlib');
    const e = ecosysteme('forks');
    const parent = [meta(0, { id: 'thr-p' }), ctxTour(0, 'gpt-6.2-sol'),
      compte(1, u(1000, 200, 10), u(1000, 200, 10)), compte(2, u(3000, 700, 30), u(2000, 500, 20))];
    // Fil parent archivé par Codex sous forme compressée.
    writeFileSync(join(e.sessions, 'rollout-parent.jsonl.zst'), zstdCompressSync(Buffer.from(`${parent.join('\n')}\n`)));
    // Sous-agent : recopie les deux événements du parent à l'heure du fork, puis travaille.
    writeFileSync(join(e.sessions, 'rollout-enfant.jsonl'), [
      meta(30, { id: 'thr-e', thread_source: 'subagent', forked_from_id: 'thr-p' }), ctxTour(30, 'gpt-6.2-sol'),
      compte(30, u(1000, 200, 10), u(1000, 200, 10)), compte(30, u(3000, 700, 30), u(2000, 500, 20)),
      compte(31, u(3500, 700, 35), u(500, 0, 5)),
      // Reprise : le cumul saute sans requête correspondante ; seule la dernière requête compte.
      compte(40, u(9_000_000, 700, 40), u(100, 0, 5)),
    ].join('\n') + '\n');
    const stats = statistiques(e.env, new Date(t0 + 3600000));
    const codexJour = stats.days.find((d) => d.agent === 'codex');
    assert.equal(codexJour.requests, 4);
    assert.equal(codexJour.input + codexJour.cacheRead + codexJour.output, 1010 + 2020 + 505 + 105);
    assert.equal(codexJour.subagentRequests, 2);
    assert.equal(stats.sources.codex.files, 2);
  });
});

describe('Compte Codex (account/usage/read)', () => {
  const reponse = {
    summary: { lifetimeTokens: 300, peakDailyTokens: 200, longestRunningTurnSec: 23458, currentStreakDays: 2, longestStreakDays: 2 },
    dailyUsageBuckets: [{ startDate: '2026-11-21', tokens: 200 }, { startDate: '2026-11-20', tokens: '100' },
      { startDate: PRIVE, tokens: 5 }, { startDate: '2026-11-19', tokens: -1 }],
    threadUsage: null, accountId: PRIVE,
  };

  test('ne garde que des nombres et des dates, jours triés', () => {
    const c = compteDepuisReponse(reponse, '2026-11-22T10:00:00.000Z');
    assert.deepEqual(c.days, [{ date: '2026-11-20', total: 100 }, { date: '2026-11-21', total: 200 }]);
    assert.deepEqual(c.summary, { lifetimeTokens: 300, peakDailyTokens: 200, longestTurnSeconds: 23458, currentStreakDays: 2, longestStreakDays: 2 });
    assert.equal(c.first, '2026-11-20');
    assert.equal(c.last, '2026-11-21');
    assert.equal(c.timezone, 'UTC');
    assert.ok(!JSON.stringify(c).includes(PRIVE));
    assert.equal(compteDepuisReponse({ summary: {} }, 'x'), null);
  });

  test('cache relu tant qu’il est frais, ancien instantané gardé si le serveur échoue', async () => {
    const chemin = join(racine, 'compte', 'codex-compte.json');
    let appels = 0;
    const lire = async () => { appels += 1; return reponse; };
    const t = new Date('2026-11-22T10:00:00Z');
    const a = await compteCodex({ chemin, maintenant: t, lire });
    assert.equal(a.error, null);
    assert.equal(a.codex.summary.lifetimeTokens, 300);
    const b = await compteCodex({ chemin, maintenant: new Date(t.getTime() + 5 * 60000), lire });
    assert.equal(appels, 1);
    assert.equal(b.codex.ageMinutes, 5);
    const c = await compteCodex({ chemin, maintenant: new Date(t.getTime() + 60 * 60000), lire: async () => { throw new Error(PRIVE); } });
    assert.equal(c.error, 'lecture impossible');
    assert.equal(c.codex.ageMinutes, 60);
    assert.equal(c.codex.days.length, 2);
  });

  test('sans cache et sans serveur : aucun instantané ; « off » désactive la lecture', async () => {
    const r = await compteCodex({ chemin: join(racine, 'compte-absent', 'c.json'), lire: async () => { throw new Error('délai dépassé'); } });
    assert.deepEqual(r, { codex: null, error: 'délai dépassé' });
    assert.equal(cheminCompte({ HYDROGENE_CODEX_COMPTE: 'off' }), null);
    assert.deepEqual(await compteCodex({ chemin: null, lire: async () => { throw new Error('appel interdit'); } }), { codex: null, error: null });
  });

  test('le résumé texte signale le compte à part des journaux locaux', () => {
    const stats = statistiques(ecosysteme('resume-compte').env, new Date(t0));
    stats.account = { codex: compteDepuisReponse(reponse, '2026-11-22T10:00:00.000Z'), error: null };
    assert.match(resume(stats, new Date(t0)), /Compte Codex \(tous appareils, jours UTC jusqu’au 2026-11-21\) : 300 jetons/);
  });
});
