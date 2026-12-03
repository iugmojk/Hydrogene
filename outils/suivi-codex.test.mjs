import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { analyser } from './codex-quota.mjs';
import { arbreCodex, filRacine, instantaneQuotaRollout, lireFilsCodex, lireRollout } from './suivi-codex.mjs';

const PRIVE = 'TEXTE_PRIVE';
const maintenant = new Date(2026, 10, 19, 12, 0, 0);
const iso = (minutes) => new Date(maintenant.getTime() + minutes * 60000).toISOString();
const sec = (minutes) => Math.floor((maintenant.getTime() + minutes * 60000) / 1000);

const T = { R: '01a00000-0000-7000-8000-000000000001', A: '01a00000-0000-7000-8000-00000000000a', B: '01a00000-0000-7000-8000-00000000000b', G: '01a00000-0000-7000-8000-0000000000c0', I: '01a00000-0000-7000-8000-0000000000d1', X: '01a00000-0000-7000-8000-0000000000e1', GU: '01a00000-0000-7000-8000-0000000000f1', GR: '01a00000-0000-7000-8000-0000000000f2', F: '01a00000-0000-7000-8000-0000000000f3' };

const l = (minutes, type, payload) => JSON.stringify({ timestamp: iso(minutes), ordinal: 0, type, payload });
const ev = (minutes, payload) => l(minutes, 'event_msg', payload);
const meta = (minutes, thread, extra = {}) => l(minutes, 'session_meta', { id: thread, cwd: `C:\\${PRIVE}`, base_instructions: PRIVE, thread_source: 'user', ...extra });
const enfantMeta = (minutes, thread, parent, path, depth, nickname) => meta(minutes, thread, {
  thread_source: 'subagent', parent_thread_id: parent, agent_path: path, agent_nickname: nickname,
  source: { subagent: { thread_spawn: { parent_thread_id: parent, depth, agent_path: path, agent_nickname: nickname, agent_role: PRIVE } } },
});
const contexte = (minutes, model, effort, turn) => l(minutes, 'turn_context', { turn_id: turn, model, effort, cwd: PRIVE });
const debutTour = (minutes, turn) => ev(minutes, { type: 'task_started', turn_id: turn, started_at: sec(minutes) });
const finTour = (minutes, turn) => ev(minutes, { type: 'task_complete', turn_id: turn, completed_at: sec(minutes), last_agent_message: PRIVE });
const abandon = (minutes, turn) => ev(minutes, { type: 'turn_aborted', reason: 'interrupted', turn_id: turn });
const appel = (minutes, name, args, callId) => l(minutes, 'response_item', { type: 'function_call', name, call_id: callId, arguments: JSON.stringify({ message: PRIVE, ...args }) });
const sortie = (minutes, callId, output) => l(minutes, 'response_item', { type: 'function_call_output', call_id: callId, output: JSON.stringify(output) });
const message = (minutes) => l(minutes, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: PRIVE }] });
const quota = (minutes, limite, p5, ps, extra = {}) => ev(minutes, {
  type: 'token_count', info: { texte: PRIVE },
  rate_limits: { limit_id: limite, primary: p5 == null ? null : { used_percent: p5, window_minutes: 300, resets_at: sec(minutes + 200) }, secondary: ps == null ? null : { used_percent: ps, window_minutes: 10080, resets_at: sec(minutes + 5000) }, credits: null, plan_type: 'pro', rate_limit_reached_type: null, ...extra },
});
const activite = (minutes, kind, thread, path, model, effort) => ev(minutes, { type: 'item_completed', item: { type: 'SubAgentActivity', id: 'x', kind, agent_thread_id: thread, agent_path: path, model, reasoning_effort: effort } });

const nomFichier = (heure, thread) => `rollout-2026-11-19T${heure}-${thread}.jsonl`.replace(/-.jsonl$/, '.jsonl');

describe('suivi-codex', () => {
  let racine;
  let dossierJour;
  const ecrire = (heure, thread, lignes, fin = '\n') => {
    const fichier = join(dossierJour, nomFichier(heure, thread));
    writeFileSync(fichier, lignes.join('\n') + fin);
    return fichier;
  };

  before(() => {
    racine = mkdtempSync(join(tmpdir(), 'suivi-codex-'));
    dossierJour = join(racine, '2026', '11', '19');
    mkdirSync(dossierJour, { recursive: true });

    // Racine : deux enfants lancés en parallèle (a échoue, b tourne), un petit-enfant,
    // un enfant interrompu, un enfant relancé après completed.
    ecrire('10-00-00', T.R, [
      meta(-120, T.R),
      contexte(-119, 'gpt-6.2-sol', 'medium', 'tr1'),
      debutTour(-119, 'tr1'),
      message(-118),
      appel(-100, 'spawn_agent', { task_name: 'a', model: 'gpt-6-luna', reasoning_effort: 'low', fork_turns: 'none' }, 'c1'),
      appel(-99, 'spawn_agent', { task_name: 'b', model: 'gpt-6.2-astra', reasoning_effort: 'high' }, 'c2'),
      appel(-98, 'spawn_agent', { task_name: 'i', model: `${PRIVE} secret`, reasoning_effort: PRIVE }, 'c3'),
      appel(-97, 'spawn_agent', { task_name: 'x' }, 'c4'),
      appel(-96, 'TEXTE_PRIVE outil', {}, 'c5'),
      activite(-95, 'started', T.A, '/root/a', 'gpt-6-luna', 'low'),
      activite(-94, 'started', T.B, '/root/b', null, null),
      quota(-90, 'codex', 10, 20),
      quota(-80, 'codex_autre', 99, 99),
      appel(-20, 'list_agents', {}, 'c6'),
      sortie(-19, 'c6', { agents: [
        { agent_name: '/root/a', agent_status: { errored: `${PRIVE} erreur` }, last_task_message: PRIVE },
        { agent_name: '/root/b', agent_status: 'running', last_task_message: PRIVE },
        { agent_name: '/root/b/g', agent_status: { completed: PRIVE } },
        { agent_name: '/root/i', agent_status: { completed: PRIVE } },
        { agent_name: '/root/x', agent_status: 'running' },
      ] }),
      appel(-5, 'exec_command', {}, 'c7'),
    ]);
    // Enfant a : tour ouvert jamais fini (l'échec ne se voit que par list_agents du parent).
    ecrire('10-05-00', T.A, [
      enfantMeta(-95, T.A, T.R, '/root/a', 1, 'Alice'),
      contexte(-94, 'gpt-6-luna', 'low', 'ta1'),
      debutTour(-94, 'ta1'),
      appel(-60, 'exec_command', {}, 'a1'),
      appel(-50, 'read_file', {}, 'a2'),
    ]);
    // Enfant b : ouvert en même temps que a, avec un quota plus récent.
    ecrire('10-06-00', T.B, [
      enfantMeta(-94, T.B, T.R, '/root/b', 1, 'Bob'),
      contexte(-93, 'gpt-6.2-astra', 'high', 'tb1'),
      debutTour(-93, 'tb1'),
      appel(-40, 'exec_command', {}, 'b1'),
      appel(-10, 'spawn_agent', { task_name: 'g', model: 'gpt-6-luna', reasoning_effort: 'minimal' }, 'b2'),
      appel(-9, 'apply_patch', {}, 'b3'),
      quota(-3, 'codex', 35, 41, { credits: { has_credits: false, unlimited: false } }),
    ]);
    // Petit-enfant (depth 2), terminé.
    ecrire('10-30-00', T.G, [
      enfantMeta(-9, T.G, T.B, '/root/b/g', 2, 'Gigi'),
      contexte(-8, 'gpt-6-luna', 'minimal', 'tg1'),
      debutTour(-8, 'tg1'),
      appel(-7, 'exec_command', {}, 'g1'),
      finTour(-6, 'tg1'),
    ]);
    // Enfant interrompu.
    ecrire('10-31-00', T.I, [
      enfantMeta(-97, T.I, T.R, '/root/i', 1, 'Ines'),
      contexte(-96, 'gpt-6-luna', 'low', 'ti1'),
      debutTour(-96, 'ti1'),
      appel(-95, 'exec_command', {}, 'i1'),
      abandon(-30, 'ti1'),
    ]);
    // Enfant relancé : terminé puis nouveau tour.
    ecrire('10-32-00', T.X, [
      enfantMeta(-96, T.X, T.R, '/root/x', 1, 'Xena'),
      contexte(-95, 'gpt-6-luna', 'low', 'tx1'),
      debutTour(-95, 'tx1'),
      appel(-94, 'exec_command', {}, 'x1'),
      appel(-93, 'exec_command', {}, 'x2'),
      finTour(-90, 'tx1'),
      contexte(-15, 'gpt-6.2-sol', 'high', 'tx2'),
      debutTour(-15, 'tx2'),
      appel(-14, 'read_file', {}, 'x3'),
    ]);
    // Guardian (deux formes) et fork : exclus.
    ecrire('10-40-00', T.GU, [
      meta(-50, T.GU, { thread_source: 'subagent', parent_thread_id: T.R, source: { subagent: { other: 'guardian' } } }),
      debutTour(-49, 'tgu'),
    ]);
    ecrire('10-41-00', T.GR, [
      meta(-50, T.GR, { thread_source: 'guardian_review', parent_thread_id: T.R }),
      debutTour(-49, 'tgr'),
    ]);
    ecrire(`10-42-00-${T.R}_${T.F}`, '', [
      meta(-50, T.F, { history_base: { thread_id: T.R, end_ordinal_exclusive: 3, end_byte_offset: 100 } }),
      debutTour(-49, 'tf'),
    ]);
    // Dossier trop ancien : ignoré.
    const ancien = join(racine, '2026', '10', '01');
    mkdirSync(ancien, { recursive: true });
    writeFileSync(join(ancien, 'rollout-2026-10-01T10-00-00-01a00000-0000-7000-8000-0000000000aa.jsonl'), [
      JSON.stringify({ timestamp: iso(-60 * 24 * 40), type: 'session_meta', payload: { id: 'ancien' } }),
    ].join('\n') + '\n');
  });

  after(() => rmSync(racine, { recursive: true, force: true }));

  test('arbre : racine, deux enfants en parallèle dont un échoue, petit-enfant, interrompu, relancé', () => {
    const { fils } = lireFilsCodex({ racine, maintenant, cache: new Map() });
    assert.deepEqual(fils.map((f) => f.thread).sort(), [T.A, T.B, T.G, T.I, T.R, T.X].sort());
    const arbre = arbreCodex(fils, T.R);
    const par = Object.fromEntries(arbre.map((f) => [f.thread, f]));
    assert.equal(arbre.length, 6);
    assert.equal(arbre[0].thread, T.R);
    assert.equal(par[T.R].depth, 0);
    assert.equal(par[T.R].state, 'running');
    assert.equal(par[T.R].fournisseur, 'gpt');
    assert.equal(par[T.R].tools, 7, 'appels du tour courant de la racine');
    assert.equal(par[T.R].lastTool, 'exec_command');
    // Deux enfants avec un tour ouvert en même temps.
    assert.equal(par[T.B].state, 'running');
    assert.ok(par[T.A].debut && par[T.B].debut && Date.parse(par[T.A].maj) > Date.parse(par[T.B].debut));
    // L'échec ne vient que de list_agents du parent.
    assert.equal(par[T.A].state, 'failed');
    assert.equal(fils.find((f) => f.thread === T.A).state, 'running', 'le fil seul ne dit pas l\'échec');
    // Petit-enfant.
    assert.equal(par[T.G].depth, 2);
    assert.equal(par[T.G].parent, T.B);
    assert.equal(par[T.G].path, '/root/b/g');
    assert.equal(par[T.G].state, 'completed');
    assert.equal(par[T.G].nickname, 'Gigi');
    // list_agents dit « completed » pour i : le fil lui-même reste interrompu.
    assert.equal(par[T.I].state, 'interrupted');
    // Relancé après completed.
    assert.equal(par[T.X].state, 'running');
    assert.equal(par[T.X].tours, 2);
    assert.equal(par[T.X].tools, 1);
    assert.equal(par[T.X].lastTool, 'read_file');
    assert.equal(par[T.X].model, 'gpt-6.2-sol');
    assert.equal(par[T.X].effort, 'high');
    // Modèle demandé distinct de l'observé.
    assert.equal(par[T.A].requestedModel, 'gpt-6-luna');
    assert.equal(par[T.A].requestedEffort, 'low');
    assert.equal(par[T.B].requestedModel, 'gpt-6.2-astra');
    assert.equal(par[T.B].requestedEffort, 'high');
    assert.equal(par[T.G].requestedModel, 'gpt-6-luna');
    assert.equal(par[T.G].requestedEffort, 'minimal');
    assert.equal(par[T.I].requestedModel, null, 'modèle hors motif refusé');
    assert.equal(par[T.I].requestedEffort, null);
    assert.equal(par[T.X].requestedModel, null);
  });

  test('exclusion : guardian et fork', () => {
    const { fils } = lireFilsCodex({ racine, maintenant, cache: new Map() });
    const threads = fils.map((f) => f.thread);
    for (const exclu of [T.GU, T.GR, T.F, 'ancien']) assert.ok(!threads.includes(exclu), exclu);
    assert.equal(lireRollout(meta(0, T.GU, { source: { subagent: { other: 'guardian' } } })), null);
    assert.equal(lireRollout(meta(0, T.GR, { thread_source: 'guardian_review' })), null);
    assert.equal(lireRollout(meta(0, T.F, { history_base: { thread_id: T.R } })), null);
    assert.equal(lireRollout(meta(0, T.R), { nomFichier: `rollout-x-${T.R}_${T.F}.jsonl` }), null);
    assert.equal(lireRollout(meta(0, T.R))?.thread, T.R);
  });

  test('quota le plus récent, compatible avec analyser', () => {
    const { fils, quota: q } = lireFilsCodex({ racine, maintenant, cache: new Map() });
    assert.equal(q.source, 'rollout');
    assert.equal(q.mesureA, iso(-3));
    assert.equal(q.fenetres['5h'].utilisePct, 35);
    assert.equal(q.fenetres.semaine.utilisePct, 41);
    assert.equal(q.fenetres['5h'].resetA, iso(197));
    assert.equal(q.bloque, false);
    assert.equal(q.creditsPayants, false);
    // Le limiteur autre que « codex » est ignoré dans le fil racine.
    assert.equal(fils.find((f) => f.thread === T.R).quota.fenetres['5h'].utilisePct, 10);
    const a = analyser(q, maintenant);
    assert.equal(a.code, 0);
    assert.equal(a.utilisable, true);
    assert.equal(a.fenetre5hRestant, 65);
    assert.equal(a.semaineRestant, 59);
    assert.equal(a.ageMinutes, 3);
    // Bloqué ou presque épuisé.
    assert.equal(analyser(instantaneQuotaRollout({ limit_id: 'codex', primary: { used_percent: 96, resets_at: sec(60) }, secondary: { used_percent: 10, resets_at: sec(600) } }, iso(-1)), maintenant).code, 2);
    const bloque = instantaneQuotaRollout({ primary: { used_percent: 10, resets_at: sec(60) }, secondary: null, rate_limit_reached_type: 'primary' }, iso(-1));
    assert.equal(bloque.bloque, true);
    assert.equal(analyser(bloque, maintenant).code, 2);
    assert.equal(instantaneQuotaRollout({ limit_id: 'autre', primary: { used_percent: 1 } }, iso(0)), null);
    assert.equal(instantaneQuotaRollout({ limit_id: 'codex', primary: null, secondary: null }, iso(0)), null);
    assert.equal(instantaneQuotaRollout(null, iso(0)), null);
  });

  test('dernière ligne partielle ignorée, puis lue après ajout (relecture incrémentale)', () => {
    const dossier = join(racine, '2026', '11', '18');
    mkdirSync(dossier, { recursive: true });
    const fichier = join(dossier, nomFichier('23-00-00', T.F.replace('f3', 'ff')));
    const debut = [meta(-30, 'fil-partiel'), contexte(-29, 'gpt-6.2-sol', 'low', 'tp1'), debutTour(-29, 'tp1'), appel(-28, 'exec_command', {}, 'p1')].join('\n') + '\n';
    const complete = finTour(-1, 'tp1');
    writeFileSync(fichier, debut + complete.slice(0, 40));
    const cache = new Map();
    const lire = () => lireFilsCodex({ racine, maintenant, cache }).fils.find((f) => f.thread === 'fil-partiel');
    let fil = lire();
    assert.equal(fil.state, 'running');
    assert.equal(fil.tools, 1);
    const offset = cache.get(fichier).offset;
    assert.equal(offset, Buffer.byteLength(debut), 'la ligne partielle n\'est pas consommée');
    // Sans nouvelle écriture : rien n'est relu.
    assert.equal(lire().state, 'running');
    assert.equal(cache.get(fichier).offset, offset);
    appendFileSync(fichier, `${complete.slice(40)}\n${appel(0, 'read_file', {}, 'p2')}\n`);
    fil = lire();
    assert.equal(fil.state, 'completed');
    assert.equal(fil.tools, 1, 'l\'appel postérieur à la fin ne rouvre pas le tour');
    assert.equal(fil.lastTool, 'read_file');
    assert.equal(cache.get(fichier).offset, statSync(fichier).size);
    // Une dernière ligne complète mais sans saut de ligne est lue.
    appendFileSync(fichier, debutTour(1, 'tp2'));
    assert.equal(lire().state, 'running');
    assert.equal(lire().tours, 2);
    // Fichier tronqué : relu depuis le début.
    writeFileSync(fichier, debut);
    assert.equal(lire().tours, 1);
  });

  test('filRacine depuis un petit-enfant', () => {
    const { fils } = lireFilsCodex({ racine, maintenant, cache: new Map() });
    assert.equal(filRacine(fils, T.G).thread, T.R);
    assert.equal(filRacine(fils, T.B).thread, T.R);
    assert.equal(filRacine(fils, T.R).thread, T.R);
    assert.equal(filRacine(fils, 'inconnu'), null);
    // Ancêtre absent : plus haut fil connu.
    assert.equal(filRacine(fils.filter((f) => f.thread !== T.R), T.G).thread, T.B);
    assert.deepEqual(arbreCodex(fils, 'inconnu'), []);
    assert.deepEqual(arbreCodex(fils, T.B).map((f) => [f.thread, f.depth]), [[T.B, 0], [T.G, 1]]);
  });

  test('confidentialité : aucun texte privé, argument ni chemin dans la sortie', () => {
    const lecture = lireFilsCodex({ racine, maintenant, cache: new Map() });
    const texte = JSON.stringify({ lecture, arbre: arbreCodex(lecture.fils, T.R) });
    assert.ok(texte.length > 500);
    assert.ok(!texte.includes(PRIVE), 'TEXTE_PRIVE ne doit jamais ressortir');
    assert.ok(!texte.includes(racine.replaceAll('\\', '\\\\')) && !texte.includes(tmpdir().replaceAll('\\', '\\\\')), 'aucun chemin de fichier');
    assert.ok(!/cwd|base_instructions|last_task_message|arguments|output|content/.test(texte));
    // Chaînes hors motif : refusées, pas tronquées.
    const r = lireRollout([
      l(0, 'session_meta', { id: 'ok-id', agent_path: `/root/${PRIVE} secret`, agent_nickname: `${PRIVE} espace` }),
      contexte(1, `${PRIVE} modèle`, 'enorme', 'x'),
      appel(2, `${PRIVE} outil`, {}, 'c'),
    ].join('\n'));
    assert.equal(r.path, null);
    assert.equal(r.nickname, null);
    assert.equal(r.model, null);
    assert.equal(r.effort, null);
    assert.equal(r.lastTool, null);
    assert.equal(r.tools, 1);
  });

  test('list_agents : seule la clé d\'état est lue', () => {
    const fils = [
      lireRollout([meta(0, 'p'), appel(1, 'list_agents', {}, 'k'), sortie(5, 'k', { agents: [{ agent_name: '/root/e', agent_status: { errored: PRIVE }, last_task_message: PRIVE }, { agent_name: '/root/ok', agent_status: { completed: 'errored' } }] })].join('\n')),
      lireRollout([enfantMeta(0, 'e', 'p', '/root/e', 1, 'e'), debutTour(1, 't')].join('\n')),
      lireRollout([enfantMeta(0, 'ok', 'p', '/root/ok', 1, 'ok'), debutTour(1, 't')].join('\n')),
    ];
    const arbre = arbreCodex(fils, 'p');
    assert.equal(arbre.find((f) => f.thread === 'e').state, 'failed');
    assert.equal(arbre.find((f) => f.thread === 'ok').state, 'running', 'la valeur « errored » d\'un completed ne compte pas');
    assert.ok(!JSON.stringify(arbre).includes(PRIVE));
    // Activité de l'enfant postérieure au list_agents : l'échec n'est plus affirmé.
    const relance = lireRollout([enfantMeta(0, 'e', 'p', '/root/e', 1, 'e'), debutTour(1, 't'), debutTour(9, 't2')].join('\n'));
    assert.equal(arbreCodex([fils[0], relance], 'p').find((f) => f.thread === 'e').state, 'running');
  });
});
