import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createWriteStream, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { finished } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

const terminalStates = new Set(['completed', 'failed', 'stopped', 'killed']);
const stateLabels = {
  completed: 'terminé',
  failed: 'échec',
  stopped: 'arrêté',
  killed: 'arrêté',
};
const efforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

// Les événements structurés ne reprennent que des valeurs courtes et conformes à
// ces motifs : identifiants, noms d'agent ou d'outil, modèles. Tout le reste est omis.
const idPattern = /^[A-Za-z0-9_.:-]{1,128}$/;
const namePattern = /^[A-Za-z0-9_.:-]{1,64}$/;
const modelPattern = /^[A-Za-z0-9][A-Za-z0-9_.:[\]-]{0,63}$/;
export const eventFields = [
  'v', 'ts', 'kind', 'codexThread', 'session', 'agent', 'call', 'task', 'type', 'parent', 'depth',
  'state', 'model', 'effort', 'requestedModel', 'tools', 'lastTool', 'active',
];

function label(value) {
  return typeof value === 'string' ? value.replace(/[^\p{L}\p{N}_.:/ -]/gu, '').slice(0, 100) : '';
}

function pick(value, pattern) {
  return typeof value === 'string' && pattern.test(value) ? value : undefined;
}

function attested(frame) {
  const details = {};
  const model = pick(frame.model, modelPattern);
  if (model) details.model = model;
  if (efforts.includes(frame.effort)) details.effort = frame.effort;
  return details;
}

export async function followClaude(stream, write = console.log, { emit, now = () => new Date(), codexThread } = {}) {
  // Fil Codex qui a lancé le relais (variable CODEX_THREAD_ID), pour rattacher
  // l'arbre Claude à l'agent GPT appelant.
  const thread = pick(codexThread, idPattern);
  const calls = new Map();
  const tasks = new Map();
  const agents = [];
  const main = { number: 0, depth: 0, state: 'running', toolIds: new Set() };
  let mainSeen = false;
  let session;
  let result;
  let finalText;

  // Construit l'événement champ par champ (liste blanche) et n'émet que les changements.
  function report(agent, kind) {
    if (!emit) return;
    const body = {
      codexThread: thread,
      session: agent.session ?? session,
      agent: agent.number,
      call: agent.call,
      task: agent.task,
      type: agent.type,
      parent: agent.parent?.number,
      depth: agent.depth,
      state: agent.state,
      model: agent.model,
      effort: agent.effort,
      requestedModel: agent.requestedModel,
      tools: agent.tools,
      lastTool: agent.lastTool,
    };
    for (const field of Object.keys(body)) if (body[field] === undefined) delete body[field];
    const key = JSON.stringify(body);
    if (key === agent.reported) return;
    agent.reported = key;
    const active = agents.filter((other) => other.state === 'running').length;
    emit({ v: 1, ts: now().toISOString(), kind, ...body, active });
  }

  function seeMain() {
    if (mainSeen) return;
    mainSeen = true;
    report(main, 'started');
  }

  function findOrStart(callId, role, parent, details = {}) {
    let agent = calls.get(callId);
    if (!agent) {
      seeMain();
      const origin = parent ?? main;
      agent = {
        number: agents.length + 1, state: 'running', toolIds: new Set(),
        session, call: pick(callId, idPattern), type: pick(role, namePattern),
        parent: origin, depth: origin.depth + 1,
      };
      agents.push(agent);
      if (callId) calls.set(callId, agent);
      const name = label(role);
      write(`[Claude #${agent.number}] Démarré${name ? ` (${name})` : ''}${parent ? `, lancé par #${parent.number}` : ''}.`);
      Object.assign(agent, details);
      report(agent, 'started');
    } else {
      Object.assign(agent, details);
      report(agent, 'update');
    }
    return agent;
  }

  function finish(agent, state) {
    if (agent.state !== 'running') return;
    agent.state = state;
    write(`[Claude #${agent.number}] ${stateLabels[state]}.`);
    report(agent, 'state');
  }

  function progress(agent, count, tool) {
    if (agent.state !== 'running' || !Number.isInteger(count) || count < 1) return;
    agent.tools = Math.max(agent.tools ?? 0, count);
    agent.lastTool = pick(tool, namePattern) ?? agent.lastTool;
    report(agent, 'progress');
    if (agent === main) return;
    if (agent.reportedTools !== undefined && count - agent.reportedTools < 5) return;
    agent.reportedTools = count;
    const name = label(tool);
    write(`[Claude #${agent.number}] En cours, ${count} appel(s) d’outil${name ? `, dernier outil ${name}` : ''}.`);
  }

  for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
    let frame;
    try { frame = JSON.parse(line); } catch { continue; }
    if (!frame || typeof frame !== 'object') continue;
    if (!session) main.session = session = pick(frame.session_id, idPattern);

    if (frame.type === 'result') {
      result = frame;
      if (typeof frame.result === 'string' && frame.result.trim()) finalText = frame.result;
      continue;
    }

    if (frame.type === 'system' && frame.subtype === 'init' && !frame.task_id) {
      Object.assign(main, attested(frame));
      seeMain();
      report(main, 'update');
      continue;
    }

    if (frame.type === 'system' && !frame.ambient && frame.task_id) {
      const taskKey = `${frame.session_id ?? ''}/${frame.task_id}`;
      const task = tasks.get(taskKey);
      if (frame.subtype === 'task_started' && frame.task_type === 'local_agent') {
        if (task && task.runId === frame.run_id && task.callId === frame.tool_use_id) continue;
        if (task?.runId && frame.run_id && frame.run_id < task.runId) continue;
        const previous = task?.agent;
        if (previous && calls.get(frame.tool_use_id) === previous) calls.delete(frame.tool_use_id);
        const parent = tasks.get(`${frame.session_id ?? ''}/${frame.parent_task_id}`)?.agent;
        const details = attested(frame);
        const taskId = pick(frame.task_id, idPattern);
        if (taskId) details.task = taskId;
        const agent = findOrStart(frame.tool_use_id, frame.subagent_type, parent, details);
        tasks.set(taskKey, { agent, runId: frame.run_id, callId: frame.tool_use_id });
        continue;
      }
      if (task?.runId && frame.run_id && frame.run_id !== task.runId) continue;
      const agent = task?.agent ?? calls.get(frame.tool_use_id);
      if (!agent) continue;
      const state = frame.subtype === 'task_updated' ? frame.patch?.status : frame.status;
      if (['task_updated', 'task_notification'].includes(frame.subtype) && terminalStates.has(state)) {
        finish(agent, state === 'killed' ? 'stopped' : state);
      } else if (frame.subtype === 'task_progress') {
        progress(agent, frame.usage?.tool_uses, frame.last_tool_name);
      }
      continue;
    }

    const blocks = frame.message?.content;
    if (!Array.isArray(blocks)) continue;
    if (frame.type === 'assistant') {
      const parent = calls.get(frame.parent_tool_use_id);
      const owner = parent ?? (frame.parent_tool_use_id == null ? main : undefined);
      if (owner === main) seeMain();
      const model = pick(frame.message.model, modelPattern);
      if (owner && model && owner.state === 'running') {
        owner.model = model;
        report(owner, 'update');
      }
      for (const block of blocks) {
        if (block?.type !== 'tool_use' || !block.id) continue;
        if (owner) {
          owner.toolIds.add(block.id);
          progress(owner, owner.toolIds.size, block.name);
        }
        if (['Agent', 'Task'].includes(block.name)) {
          const requestedModel = pick(block.input?.model, namePattern);
          findOrStart(block.id, block.input?.subagent_type, parent, requestedModel ? { requestedModel } : {});
        }
      }
    } else if (frame.type === 'user') {
      for (const block of blocks) {
        if (block?.type !== 'tool_result') continue;
        const agent = calls.get(block.tool_use_id);
        if (!agent) continue;
        if (block.is_error) finish(agent, 'failed');
        else if (frame.tool_use_result?.status === 'completed') finish(agent, 'completed');
      }
    }
  }

  for (const agent of agents) {
    if (agent.state !== 'running') continue;
    write(`[Claude #${agent.number}] Fin du flux, état final inconnu.`);
    agent.state = 'unknown';
    report(agent, 'state');
  }
  const success = Boolean(result?.subtype === 'success' && !result.is_error);
  seeMain();
  main.state = success ? 'completed' : result ? 'failed' : 'unknown';
  report(main, 'state');
  if (!result) write('[Claude] Flux fermé sans réponse finale.');
  else if (finalText) {
    write(`[Claude] Réponse finale${result.is_error ? ' (échec)' : ''}\n${finalText.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')}`);
  } else if (result.is_error) write(`[Claude] Échec du lancement ou de la session (${label(result.subtype)}).`);
  else write('[Claude] La session a terminé sans réponse textuelle.');
  return success;
}

// Dossier lu par le panneau de suivi : HYDROGENE_EVENEMENTS, sinon
// %LOCALAPPDATA%\Hydrogene\evenements (hors du dépôt).
export function dossierEvenements(env = process.env) {
  if (env.HYDROGENE_EVENEMENTS) return env.HYDROGENE_EVENEMENTS;
  return env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Hydrogene', 'evenements') : join(homedir(), '.cache', 'hydrogene', 'evenements');
}

// `--events auto` : un fichier par appel dans le dossier du panneau.
export function cheminAuto(date = new Date(), pid = process.pid, env = process.env) {
  const horodatage = date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '');
  return join(dossierEvenements(env), `${horodatage}-${pid}.jsonl`);
}

// Journal JSONL des événements, ouvert en ajout. Le chemin est toujours fourni par
// l'appelant : aucun emplacement par défaut, donc rien d'écrit dans le dépôt.
export function openEventLog(path) {
  const target = resolve(path);
  mkdirSync(dirname(target), { recursive: true });
  const out = createWriteStream(target, { flags: 'a', encoding: 'utf8' });
  let failed = false;
  out.on('error', (error) => {
    if (!failed) console.error(`[Claude] Écriture des événements impossible (${error.code ?? error.name}).`);
    failed = true;
  });
  return {
    emit(event) {
      if (!failed) out.write(`${JSON.stringify(event)}\n`);
    },
    async close() {
      out.end();
      await finished(out).catch(() => {});
    },
  };
}

export async function runClaude(prompt, model, effort, options = {}) {
  const child = spawn('claude', ['-p', '--output-format', 'stream-json', '--verbose', '--model', model, '--effort', effort], {
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
  });
  const exit = once(child, 'close');
  child.stdin.on('error', (error) => {
    if (error.code !== 'EPIPE') console.error(`[Claude] Écriture de la consigne impossible (${error.code ?? 'erreur'}).`);
  });
  child.stdin.end(`Appel de Codex : n'appelle pas Codex.\n\n${prompt}`, 'utf8');
  const [success, [code, signal]] = await Promise.all([followClaude(child.stdout, console.log, options), exit]);
  if (signal) console.error(`[Claude] Processus interrompu (${signal}).`);
  return code || (success && !signal ? 0 : 1);
}

function usage() {
  console.error('Usage : node claude-suivi.mjs [--events <fichier.jsonl>|auto] <modèle Claude 5.5> <effort> "<consigne>"');
  console.error('Relecture sans appel Claude : node claude-suivi.mjs [--events <fichier.jsonl>] --replay < flux.jsonl');
  return 2;
}

async function main(args) {
  let replay = false;
  let eventsPath;
  let index = 0;
  for (; index < args.length; index += 1) {
    if (args[index] === '--replay') replay = true;
    else if (args[index] === '--events' && args[index + 1]?.trim()) eventsPath = args[++index];
    else if (args[index].startsWith('--events=') && args[index].length > 9) eventsPath = args[index].slice(9);
    else break;
  }
  const rest = args.slice(index);
  const [model, effort, prompt] = rest;
  const allowedModel = /^claude-(opus|sonnet|haiku)-5-5(?:-\d{8})?$/;
  const valid = replay
    ? rest.length === 0
    : rest.length === 3 && allowedModel.test(model) && efforts.includes(effort) && Boolean(prompt?.trim());
  if (!valid) return usage();
  let log;
  if (eventsPath) {
    try {
      log = openEventLog(eventsPath === 'auto' ? cheminAuto() : eventsPath);
    } catch (error) {
      console.error(`[Claude] Journal des événements impossible à ouvrir (${error.code ?? error.name}).`);
      return 2;
    }
  }
  const options = log ? { emit: log.emit, codexThread: process.env.CODEX_THREAD_ID } : {};
  try {
    if (replay) return (await followClaude(process.stdin, console.log, options)) ? 0 : 1;
    return await runClaude(prompt, model, effort, options);
  } finally {
    await log?.close();
  }
}

export async function runCli() {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(`[Claude] Le relais a échoué (${error.code ?? error.name}).`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await runCli();
