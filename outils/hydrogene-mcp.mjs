#!/usr/bin/env node
// Serveur MCP local d'Hydrogène pour l'application Codex (stdio).
//
// Outils :
//   hydrogene_suivi      arbre des agents GPT et Claude de la tâche, quotas des
//                        deux abonnements et décision de délégation. Le résultat
//                        s'affiche en texte dans le fil ; il porte aussi un
//                        widget MCP Apps (ui://hydrogene/suivi.html) qui se
//                        rafraîchit seul quand l'application rend ces widgets.
//   hydrogene_delegation ce que les quotas permettent de déléguer (Claude, ou
//                        repli GPT-6.2 Sol effort moyen), à signaler à l’utilisateur.
// Lecture seule, aucune donnée ne quitte le PC, aucun modèle n'est appelé.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { formaterDecision } from './choix-delegation.mjs';
import { etatHydrogene, resumeTexte } from './etat.mjs';
import { creerServeur } from './mcp-serveur.mjs';

export const URI_PANNEAU = 'ui://hydrogene/suivi.html';
const MIME_MCP_APP = 'text/html;profile=mcp-app';
const idFil = /^[A-Za-z0-9_.:-]{1,128}$/;

function filDemande(args) {
  const demande = typeof args?.thread === 'string' ? args.thread.trim() : '';
  if (idFil.test(demande)) return demande;
  const env = process.env.CODEX_THREAD_ID;
  return env && idFil.test(env) ? env : undefined;
}

export function outilsHydrogene({ lireEtat = etatHydrogene } = {}) {
  return [
    {
      name: 'hydrogene_suivi',
      title: 'Suivi des agents et des quotas',
      description: "Affiche, pour la tâche pilotée dans ce fil Codex, l'agent GPT principal, ses sous-agents GPT et les agents Claude lancés par le relais Hydrogène (y compris leurs sous-agents) : filiation, agents actifs en parallèle, progression, états finaux, modèle et effort quand ils sont attestés, ainsi que les quotas Claude et Codex (fenêtres, remises à zéro, fraîcheur). Passe `thread` = valeur de la variable d'environnement CODEX_THREAD_ID de ton shell ; sans elle, le fil racine le plus récemment actif est pris.",
      inputSchema: {
        type: 'object',
        properties: { thread: { type: 'string', description: 'Identifiant du fil Codex (CODEX_THREAD_ID).' } },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
      _meta: {
        ui: { resourceUri: URI_PANNEAU, visibility: ['model', 'app'] },
        'openai/outputTemplate': URI_PANNEAU,
        'openai/toolInvocation/invoking': 'Lecture de l’état des agents',
        'openai/toolInvocation/invoked': 'État des agents',
      },
      async executer(args) {
        const etat = await lireEtat({ thread: filDemande(args) });
        return { content: [{ type: 'text', text: resumeTexte(etat) }], structuredContent: etat };
      },
    },
    {
      name: 'hydrogene_delegation',
      title: 'Choix de délégation selon les quotas',
      description: "Dit ce que les quotas mesurés permettent de déléguer : Claude (Opus 5.5, Sonnet 5.5, Haiku 5.5 au choix du pilote) si le quota Claude est frais et suffisant, sinon repli GPT-6.2 Sol en effort moyen par défaut, et rien côté GPT si Codex est à 5 % ou moins. Les lignes « À signaler » sont à transmettre à l’utilisateur. Le pilote garde le choix des missions, modèles et efforts.",
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
      async executer() {
        const etat = await lireEtat({});
        return {
          content: [{ type: 'text', text: formaterDecision(etat.delegation) }],
          structuredContent: { delegation: etat.delegation, quotas: etat.quotas },
        };
      },
    },
  ];
}

export function ressourcesHydrogene() {
  const chemin = fileURLToPath(new URL('./panneau.html', import.meta.url));
  return [{
    uri: URI_PANNEAU,
    name: 'hydrogene-suivi',
    title: 'Suivi Hydrogène',
    mimeType: MIME_MCP_APP,
    _meta: { ui: { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [] } } },
    async lire() {
      return {
        uri: URI_PANNEAU,
        mimeType: MIME_MCP_APP,
        text: readFileSync(chemin, 'utf8'),
        _meta: { ui: { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [] } } },
      };
    },
  }];
}

export function serveurHydrogene(options) {
  return creerServeur({
    nom: 'hydrogene',
    version: '0.2.0',
    instructions: "Hydrogène suit les agents GPT et Claude d'une tâche et les quotas des deux abonnements. Appelle hydrogene_delegation avant de déléguer, et hydrogene_suivi pour montrer l’état à l’utilisateur.",
    outils: outilsHydrogene(options),
    ressources: ressourcesHydrogene(),
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  await serveurHydrogene().ecouter();
}
