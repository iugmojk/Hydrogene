import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { eventFields, followClaude } from './claude-suivi.mjs';

const launcher = fileURLToPath(new URL('./claude-suivi.mjs', import.meta.url));
const assistant = (id, name, input = {}, parent = null) => ({
  type: 'assistant', parent_tool_use_id: parent,
  message: { content: [{ type: 'tool_use', id, name, input }] },
});
const toolResult = (id, status, isError = false) => ({
  type: 'user', tool_use_result: { status },
  message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: isError }] },
});
const task = (subtype, properties) => ({ type: 'system', subtype, session_id: 'session', ...properties });
const done = { type: 'result', subtype: 'success', is_error: false, result: 'Synthèse.' };
const line = (frame) => `${JSON.stringify(frame)}\n`;

test('les événements de deux agents arrivent avant la réponse finale', async () => {
  const stream = new PassThrough();
  const output = [];
  let resolveLive;
  const live = new Promise((resolve) => { resolveLive = resolve; });
  const completion = followClaude(stream, (message) => {
    output.push(message);
    if (message === '[Claude #2] terminé.') resolveLive();
  });
  stream.write(line(assistant('review', 'Agent', { subagent_type: 'reviewer', prompt: 'CONSIGNE_PRIVÉE' })));
  stream.write(line(task('task_started', { task_type: 'local_agent', task_id: 'agent-a', tool_use_id: 'review', run_id: 'a' })));
  stream.write(line(toolResult('review', 'async_launched')));
  stream.write(line(assistant('inspect', 'Agent', { subagent_type: 'Explore' }, 'review')));
  stream.write(line(assistant('read', 'Read', { file_path: 'CHEMIN_PRIVÉ' }, 'inspect')));
  stream.write(line(toolResult('inspect', 'completed')));
  await live;
  assert.deepEqual(output, [
    '[Claude #1] Démarré (reviewer).',
    '[Claude #1] En cours, 1 appel(s) d’outil, dernier outil Agent.',
    '[Claude #2] Démarré (Explore), lancé par #1.',
    '[Claude #2] En cours, 1 appel(s) d’outil, dernier outil Read.',
    '[Claude #2] terminé.',
  ]);
  stream.write(line(task('task_notification', { task_id: 'agent-a', run_id: 'a', status: 'completed' })));
  stream.write(line(done));
  stream.end(line({ ...done, result: '' }));
  assert.equal(await completion, true);
  assert.deepEqual(output.slice(5), ['[Claude #1] terminé.', '[Claude] Réponse finale\nSynthèse.']);
});

test('reprise, commande en arrière-plan, arrêt et flux tronqué', async () => {
  const output = [];
  const started = { task_type: 'local_agent', task_id: 'agent-a', tool_use_id: 'call-a', run_id: 'a' };
  const frames = [
    task('task_started', { task_id: 'shell', task_type: 'local_bash' }),
    task('task_started', started),
    task('task_updated', { task_id: 'agent-a', run_id: 'a', patch: { status: 'killed' } }),
    task('task_started', started),
    task('task_started', { ...started, run_id: 'b', tool_use_id: 'call-b' }),
    task('task_notification', { task_id: 'agent-a', run_id: 'a', status: 'completed' }),
  ];
  assert.equal(await followClaude(Readable.from(frames.map(line)), (message) => output.push(message)), false);
  assert.deepEqual(output, [
    '[Claude #1] Démarré.',
    '[Claude #1] arrêté.',
    '[Claude #2] Démarré.',
    '[Claude #2] Fin du flux, état final inconnu.',
    '[Claude] Flux fermé sans réponse finale.',
  ]);
});

test('le CLI relit un flux sur stdin sans lancer Claude', async () => {
  const child = spawn(process.execPath, [launcher, '--replay'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const finished = once(child, 'close');
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (part) => { output += part; });
  child.stdin.end(line(done));
  assert.deepEqual(await finished, [0, null]);
  assert.match(output, /Réponse finale\nSynthèse\./);
});

// Flux inventé : session principale, deux sous-agents en parallèle, un petit-enfant.
const secrets = ['CONSIGNE_PRIVÉE', 'CHEMIN_PRIVÉ', 'CONTENU_PRIVÉ', 'TEXTE_RÉSULTAT'];
const parallelFrames = [
  { type: 'system', subtype: 'init', session_id: 'sess-1', model: 'claude-opus-5-5', cwd: 'C:/CHEMIN_PRIVÉ', tools: ['Agent', 'Read'] },
  {
    type: 'assistant', parent_tool_use_id: null, session_id: 'sess-1',
    message: {
      model: 'claude-opus-5-5',
      content: [
        { type: 'text', text: 'CONSIGNE_PRIVÉE' },
        { type: 'tool_use', id: 'call-a', name: 'Agent', input: { subagent_type: 'reviewer', model: 'sonnet', prompt: 'CONSIGNE_PRIVÉE' } },
        { type: 'tool_use', id: 'call-b', name: 'Agent', input: { subagent_type: 'Explore', description: 'CONSIGNE_PRIVÉE', prompt: 'CHEMIN_PRIVÉ' } },
      ],
    },
  },
  task('task_started', { session_id: 'sess-1', task_type: 'local_agent', task_id: 'task-a', tool_use_id: 'call-a', run_id: 'a', description: 'CONSIGNE_PRIVÉE' }),
  task('task_started', { session_id: 'sess-1', task_type: 'local_agent', task_id: 'task-b', tool_use_id: 'call-b', run_id: 'b', prompt: 'CONSIGNE_PRIVÉE' }),
  {
    type: 'assistant', parent_tool_use_id: 'call-a',
    message: { model: 'claude-sonnet-5-5', content: [{ type: 'tool_use', id: 'call-c', name: 'Agent', input: { subagent_type: 'Explore', prompt: 'CONSIGNE_PRIVÉE' } }] },
  },
  assistant('read', 'Read', { file_path: 'CHEMIN_PRIVÉ' }, 'call-c'),
  task('task_progress', { session_id: 'sess-1', task_id: 'task-b', run_id: 'b', usage: { tool_uses: 3 }, last_tool_name: 'Grep', description: 'CHEMIN_PRIVÉ' }),
  { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'read', content: 'CONTENU_PRIVÉ' }] } },
  {
    type: 'user', tool_use_result: { status: 'completed', content: 'TEXTE_RÉSULTAT' },
    message: { content: [{ type: 'tool_result', tool_use_id: 'call-c', content: [{ type: 'text', text: 'TEXTE_RÉSULTAT' }] }] },
  },
  task('task_notification', { session_id: 'sess-1', task_id: 'task-a', run_id: 'a', status: 'completed', summary: 'TEXTE_RÉSULTAT' }),
  task('task_updated', { session_id: 'sess-1', task_id: 'task-b', run_id: 'b', patch: { status: 'failed', error: 'CHEMIN_PRIVÉ' } }),
  { type: 'result', subtype: 'success', is_error: false, session_id: 'sess-1', result: 'TEXTE_RÉSULTAT' },
];

async function collect(frames) {
  const events = [];
  const output = [];
  const success = await followClaude(Readable.from(frames.map(line)), (message) => output.push(message), {
    emit: (event) => events.push(event),
    now: () => new Date('2026-01-01T00:00:00Z'),
  });
  return { events, output, success };
}
const last = (events, agent) => events.filter((event) => event.agent === agent).at(-1);

test('événements : parallélisme, filiation sur deux niveaux et modèles attestés', async () => {
  const { events, output, success } = await collect(parallelFrames);
  assert.equal(success, true);

  const started = (agent) => events.find((event) => event.agent === agent && event.kind === 'started');
  assert.equal(started(0).model, 'claude-opus-5-5');
  assert.equal(started(1).active, 1);
  assert.equal(started(2).active, 2);
  assert.equal(Math.max(...events.map((event) => event.active)), 3);

  assert.deepEqual([last(events, 1).parent, last(events, 1).depth], [0, 1]);
  assert.deepEqual([last(events, 2).parent, last(events, 2).depth], [0, 1]);
  assert.deepEqual([last(events, 3).parent, last(events, 3).depth], [1, 2]);
  assert.equal(last(events, 0).parent, undefined);

  assert.equal(last(events, 1).model, 'claude-sonnet-5-5');
  assert.equal(last(events, 1).requestedModel, 'sonnet');
  assert.equal('model' in last(events, 2), false);
  assert.equal('model' in last(events, 3), false);
  assert.equal(events.some((event) => 'effort' in event), false);

  assert.deepEqual(events.filter((event) => event.kind === 'state').map((event) => [event.agent, event.state, event.active]), [
    [3, 'completed', 2], [1, 'completed', 1], [2, 'failed', 0], [0, 'completed', 0],
  ]);
  assert.deepEqual([last(events, 2).tools, last(events, 2).lastTool], [3, 'Grep']);
  assert.deepEqual([last(events, 3).tools, last(events, 3).lastTool], [1, 'Read']);
  assert.deepEqual([last(events, 0).tools, last(events, 0).lastTool], [2, 'Agent']);
  assert.deepEqual([last(events, 1).task, last(events, 1).call, last(events, 1).type], ['task-a', 'call-a', 'reviewer']);
  assert.ok(events.every((event) => event.session === 'sess-1' && event.ts === '2026-01-01T00:00:00.000Z' && event.v === 1));

  // Le texte humain ne change pas quand les événements sont activés.
  const plain = [];
  await followClaude(Readable.from(parallelFrames.map(line)), (message) => plain.push(message));
  assert.deepEqual(output, plain);
});

test('événements : liste blanche de champs et aucune donnée sensible', async () => {
  const hostile = [
    ...parallelFrames.slice(0, -1),
    task('task_started', {
      session_id: 'sess-1', task_type: 'local_agent', task_id: 'task-d', tool_use_id: 'call-d', run_id: 'd',
      subagent_type: '../CHEMIN_PRIVÉ', model: 'CONSIGNE_PRIVÉE effort', effort: 'CONSIGNE_PRIVÉE',
    }),
    task('task_progress', { session_id: 'sess-1', task_id: 'task-d', run_id: 'd', usage: { tool_uses: 1 }, last_tool_name: 'Read CHEMIN_PRIVÉ' }),
    parallelFrames.at(-1),
  ];
  const { events } = await collect(hostile);
  const serialized = events.map((event) => JSON.stringify(event)).join('\n');
  for (const secret of secrets) assert.equal(serialized.includes(secret), false, secret);
  assert.equal(serialized.includes('cwd'), false);
  for (const event of events) {
    for (const key of Object.keys(event)) assert.ok(eventFields.includes(key), key);
    for (const value of Object.values(event)) assert.ok(['string', 'number'].includes(typeof value));
  }
  const intruder = last(events, 4);
  assert.deepEqual(
    [intruder.type, intruder.model, intruder.effort, intruder.lastTool, intruder.tools, intruder.state],
    [undefined, undefined, undefined, undefined, 1, 'unknown'],
  );
});

test('le CLI écrit les événements en JSONL sans changer la sortie texte', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'hydrogene-test-'));
  try {
    const file = join(folder, 'sous-dossier', 'evenements.jsonl');
    const frames = [
      { type: 'system', subtype: 'init', session_id: 'sess-2', model: 'claude-haiku-5-5', effort: 'low' },
      task('task_started', { task_type: 'local_agent', task_id: 'agent-a', tool_use_id: 'call-a', run_id: 'a', subagent_type: 'Explore' }),
    ];
    const child = spawn(process.execPath, [launcher, '--events', file, '--replay'], { stdio: ['pipe', 'pipe', 'pipe'] });
    const closed = once(child, 'close');
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (part) => { output += part; });
    child.stdin.end(frames.map(line).join(''));
    assert.deepEqual(await closed, [1, null]);
    assert.equal(output, '[Claude #1] Démarré (Explore).\n[Claude #1] Fin du flux, état final inconnu.\n[Claude] Flux fermé sans réponse finale.\n');
    const events = readFileSync(file, 'utf8').trim().split('\n').map((entry) => JSON.parse(entry));
    assert.deepEqual(events.map((event) => [event.kind, event.agent, event.state, event.active]), [
      ['started', 0, 'running', 0], ['started', 1, 'running', 1], ['state', 1, 'unknown', 0], ['state', 0, 'unknown', 0],
    ]);
    assert.deepEqual([events[0].model, events[0].effort, events[1].task, events[1].parent], ['claude-haiku-5-5', 'low', 'agent-a', 0]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
