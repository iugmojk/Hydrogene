// Scénario complet sur données synthétiques : un agent GPT principal, un
// sous-agent GPT qui lance le relais Claude, deux agents Claude en parallèle
// dont un lance un sous-agent, et les deux quotas. Le serveur MCP est lancé
// comme le ferait Codex (stdio) ; aucun modèle n'est appelé.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { after, before, test } from 'node:test';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { followClaude } from './claude-suivi.mjs';

const PRIVE = 'TEXTE_PRIVE';
const serveur = fileURLToPath(new URL('./hydrogene-mcp.mjs', import.meta.url));
const maintenant = Date.now();
const iso = (min) => new Date(maintenant + min * 60000).toISOString();
const sec = (min) => Math.floor((maintenant + min * 60000) / 1000);
const R = '01b00000-0000-7000-8000-000000000001';
const A = '01b00000-0000-7000-8000-00000000000a';

const l = (min, type, payload) => JSON.stringify({ timestamp: iso(min), ordinal: 0, type, payload });
const ev = (min, payload) => l(min, 'event_msg', payload);
const rollouts = {
  [R]: [
    l(-10, 'session_meta', { id: R, thread_source: 'user', cwd: PRIVE }),
    l(-10, 'turn_context', { turn_id: 't1', model: 'gpt-6.2-sol', effort: 'medium' }),
    ev(-10, { type: 'task_started', turn_id: 't1', started_at: sec(-10) }),
    l(-9, 'response_item', { type: 'function_call', name: 'spawn_agent', call_id: 'c1', arguments: JSON.stringify({ task_name: 'relais', message: PRIVE, model: 'gpt-6.2-sol', reasoning_effort: 'medium' }) }),
    ev(-9, { type: 'item_completed', item: { type: 'SubAgentActivity', kind: 'started', agent_thread_id: A, agent_path: '/root/relais' } }),
    ev(-1, { type: 'token_count', rate_limits: { limit_id: 'codex', primary: { used_percent: 40, window_minutes: 300, resets_at: sec(120) }, secondary: { used_percent: 20, window_minutes: 10080, resets_at: sec(6000) }, credits: { has_credits: true } } }),
  ],
  [A]: [
    l(-9, 'session_meta', { id: A, thread_source: 'subagent', parent_thread_id: R, agent_path: '/root/relais', source: { subagent: { thread_spawn: { parent_thread_id: R, depth: 1, agent_path: '/root/relais' } } } }),
    l(-9, 'turn_context', { turn_id: 'u1', model: 'gpt-6.2-sol', effort: 'medium' }),
    ev(-9, { type: 'task_started', turn_id: 'u1', started_at: sec(-9) }),
    l(-8, 'response_item', { type: 'function_call', name: 'shell_command', call_id: 'c2', arguments: JSON.stringify({ command: PRIVE }) }),
  ],
};

// Flux Claude synthétique : deux agents en parallèle, un petit-enfant.
const flux = [
  { type: 'system', subtype: 'init', session_id: 'sess-c', model: 'claude-opus-5-5' },
  { type: 'assistant', session_id: 'sess-c', parent_tool_use_id: null, message: { model: 'claude-opus-5-5', content: [
    { type: 'tool_use', id: 'x', name: 'Agent', input: { subagent_type: 'relecteur', model: 'sonnet', prompt: PRIVE } },
    { type: 'tool_use', id: 'y', name: 'Agent', input: { subagent_type: 'testeur-silencieux', model: 'haiku', prompt: PRIVE } },
  ] } },
  { type: 'assistant', session_id: 'sess-c', parent_tool_use_id: 'x', message: { model: 'claude-sonnet-5-5', content: [{ type: 'tool_use', id: 'z', name: 'Agent', input: { subagent_type: 'recherche' } }] } },
];

let dossier;
let env;
async function ecrireEvenements(frames, fin) {
  const lignes = frames.map((f) => `${JSON.stringify(f)}\n`);
  if (fin) lignes.push(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: PRIVE })}\n`);
  const sortie = [];
  let pas = 0;
  await followClaude(Readable.from(lignes), () => {}, { emit: (e) => sortie.push(e), now: () => new Date(maintenant - 5 * 60000 + 1000 * pas++), codexThread: A });
  // Relais encore en cours : pas des événements de clôture du flux synthétique.
  const visibles = fin ? sortie : sortie.filter((e) => e.state !== 'unknown');
  writeFileSync(join(env.HYDROGENE_EVENEMENTS, 'appel.jsonl'), visibles.map((e) => JSON.stringify(e)).join('\n'));
}
function ecrireQuotaClaude(mesureMin) {
  writeFileSync(env.HYDROGENE_CLAUDE_USAGE, JSON.stringify({ source: 'statusline', mesureA: iso(mesureMin), fenetres: { '5h': { utilisePct: 26, resetA: iso(150) }, semaine: { utilisePct: 2, resetA: iso(9000) } } }));
}

before(async () => {
  dossier = mkdtempSync(join(tmpdir(), 'hydrogene-mcp-'));
  const d = new Date(maintenant);
  const jour = join(dossier, 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
  mkdirSync(jour, { recursive: true });
  for (const [fil, lignes] of Object.entries(rollouts)) writeFileSync(join(jour, `rollout-2026-01-01T00-00-00-${fil}.jsonl`), `${lignes.join('\n')}\n`);
  env = {
    ...process.env,
    HYDROGENE_CODEX_SESSIONS: join(dossier, 'sessions'),
    HYDROGENE_EVENEMENTS: join(dossier, 'evenements'),
    HYDROGENE_CLAUDE_USAGE: join(dossier, 'claude-usage.json'),
    HYDROGENE_CODEX_USAGE: join(dossier, 'codex-usage.json'),
    CODEX_THREAD_ID: '',
  };
  mkdirSync(env.HYDROGENE_EVENEMENTS);
  // Cache Codex frais : le serveur d'application n'est pas lancé pendant les tests.
  writeFileSync(env.HYDROGENE_CODEX_USAGE, JSON.stringify({ source: 'app-server', mesureA: iso(0), fenetres: { '5h': { utilisePct: 40, resetA: iso(120) }, semaine: { utilisePct: 20, resetA: iso(6000) } }, bloque: false, creditsPayants: true }));
  ecrireQuotaClaude(-3);
  await ecrireEvenements(flux, false);
});
after(() => rmSync(dossier, { recursive: true, force: true }));

async function session(fn) {
  const proc = spawn(process.execPath, [serveur], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  const reponses = new Map();
  const lignes = createInterface({ input: proc.stdout });
  lignes.on('line', (ligne) => { const m = JSON.parse(ligne); reponses.get(m.id)?.(m); });
  let id = 0;
  const appeler = (method, params) => new Promise((resolve) => {
    id += 1;
    reponses.set(id, resolve);
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  try {
    const init = await appeler('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    return await fn(appeler, init);
  } finally {
    proc.stdin.end();
    proc.kill();
  }
}

test('MCP : outils déclarés avec le widget, ressource MCP Apps', () => session(async (appeler, init) => {
  assert.equal(init.result.serverInfo.name, 'hydrogene');
  assert.equal(init.result.protocolVersion, '2025-06-18');
  const { result } = await appeler('tools/list', {});
  const suivi = result.tools.find((o) => o.name === 'hydrogene_suivi');
  assert.equal(suivi._meta.ui.resourceUri, 'ui://hydrogene/suivi.html');
  assert.equal(suivi._meta['openai/outputTemplate'], 'ui://hydrogene/suivi.html');
  assert.equal('executer' in suivi, false);
  const res = await appeler('resources/read', { uri: 'ui://hydrogene/suivi.html' });
  assert.equal(res.result.contents[0].mimeType, 'text/html;profile=mcp-app');
  assert.match(res.result.contents[0].text, /ui\/initialize/);
  assert.equal((await appeler('tools/call', { name: 'inconnu', arguments: {} })).error.code, -32602);
}));

test('MCP : GPT principal, sous-agent GPT, deux Claude en parallèle, petit-enfant, deux quotas', () => session(async (appeler) => {
  const { result } = await appeler('tools/call', { name: 'hydrogene_suivi', arguments: { thread: A } });
  const e = result.structuredContent;
  assert.equal(e.racine, R);
  assert.deepEqual(e.gpt.map((n) => [n.depth, n.model, n.effort, n.state]), [[0, 'gpt-6.2-sol', 'medium', 'running'], [1, 'gpt-6.2-sol', 'medium', 'running']]);
  assert.equal(e.claude.length, 1);
  const claude = e.claude[0];
  assert.equal(claude.codexThread, A);
  assert.equal(claude.actifsMax, 3);
  assert.deepEqual(claude.agents.map((a) => [a.agent, a.type ?? null, a.parent ?? null, a.depth, a.state]), [
    [0, null, null, 0, 'running'], [1, 'relecteur', 0, 1, 'running'], [2, 'testeur-silencieux', 0, 1, 'running'], [3, 'recherche', 1, 2, 'running'],
  ]);
  assert.deepEqual(e.actifs, { gpt: 2, claude: 4, total: 6 });
  assert.equal(e.quotas.claude.code, 0);
  assert.equal(e.quotas.codex.fenetre5hRestant, 60);
  assert.ok(e.quotas.claude.fenetres.every((f) => f.resetA));
  assert.equal(e.delegation.defaut.fournisseur, 'claude');
  const texte = result.content[0].text;
  assert.match(texte, /Actifs : 6 \(GPT 2, Claude 4\)/);
  assert.match(texte, /\n {6}Claude #2 testeur-silencieux · haiku \(demandé\) · en cours/);
  assert.match(texte, /\n {8}Claude #3 recherche · modèle non attesté · en cours/);
  assert.match(texte, /Quota Claude : 5h 74 %/);
  assert.equal(JSON.stringify(result).includes(PRIVE), false);
}));

test('MCP : fil demandé introuvable, aucune autre tâche substituée', () => session(async (appeler) => {
  const { result } = await appeler('tools/call', { name: 'hydrogene_suivi', arguments: { thread: 'fil-inconnu' } });
  assert.equal(result.structuredContent.racine, null);
  assert.equal(result.structuredContent.filIntrouvable, 'fil-inconnu');
  assert.deepEqual(result.structuredContent.gpt, []);
  assert.match(result.content[0].text, /introuvable/);
}));

test('MCP : états finaux après la fin du relais', async () => {
  await ecrireEvenements([...flux,
    { type: 'user', session_id: 'sess-c', tool_use_result: { status: 'completed' }, message: { content: [{ type: 'tool_result', tool_use_id: 'z' }] } },
    { type: 'user', session_id: 'sess-c', tool_use_result: { status: 'completed' }, message: { content: [{ type: 'tool_result', tool_use_id: 'x' }] } },
    { type: 'user', session_id: 'sess-c', message: { content: [{ type: 'tool_result', tool_use_id: 'y', is_error: true, content: PRIVE }] } },
  ], true);
  await session(async (appeler) => {
    const { result } = await appeler('tools/call', { name: 'hydrogene_suivi', arguments: { thread: R } });
    const agents = result.structuredContent.claude[0].agents;
    assert.deepEqual(agents.map((a) => a.state), ['completed', 'completed', 'failed', 'completed']);
    assert.equal(result.structuredContent.claude[0].etat, 'completed');
    assert.equal(result.structuredContent.actifs.claude, 0);
  });
});

test('MCP : quota Claude périmé, repli sur GPT-6.2 Sol effort moyen signalé', async () => {
  ecrireQuotaClaude(-600);
  try {
    await session(async (appeler) => {
      const { result } = await appeler('tools/call', { name: 'hydrogene_delegation', arguments: {} });
      const d = result.structuredContent.delegation;
      assert.equal(d.claude.autorise, false);
      assert.deepEqual(d.defaut, { fournisseur: 'gpt', modele: 'gpt-6.2-sol', effort: 'medium' });
      assert.match(result.content[0].text, /À signaler : Claude indisponible.*périmée/);
      const suivi = await appeler('tools/call', { name: 'hydrogene_suivi', arguments: {} });
      assert.equal(suivi.result.structuredContent.quotas.claude.perime, true);
      assert.match(suivi.result.content[0].text, /PÉRIMÉ/);
    });
  } finally {
    ecrireQuotaClaude(-3);
  }
});
