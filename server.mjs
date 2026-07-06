#!/usr/bin/env node
/**
 * po-chat v2 — Chat local agentique sur la base de connaissances de l'équipe
 * ---------------------------------------------------------------------------
 * Zéro dépendance npm. Node >= 18. Nécessite Ollama (https://ollama.com).
 *
 * Nouveautés v2 :
 *   - Serveurs MCP illimités (stdio ou HTTP), ajoutables depuis l'interface
 *     ou via pochat.config.json — le LLM local appelle leurs tools.
 *   - Rules personnalisées : fichiers markdown injectés dans le system prompt.
 *   - Skills personnalisées : dossiers SKILL.md chargés à la demande par le
 *     modèle (même format que les skills Claude Code).
 *
 * Usage :
 *   node server.mjs --vault "~/Obsidian/SecondCerveau" [options]
 *
 * Options :
 *   --model <nom>        Modèle de chat Ollama (défaut : llama3.1:8b — doit
 *                        supporter le function calling pour utiliser les MCP)
 *   --embed-model <nom>  Modèle d'embeddings (défaut : nomic-embed-text)
 *   --port <n>           Port HTTP (défaut : 8787)
 *   --host <ip>          Interface (défaut : 127.0.0.1 ; 0.0.0.0 pour le LAN)
 *   --ollama <url>       URL d'Ollama (défaut : http://127.0.0.1:11434)
 *   --config <fichier>   Fichier de config (défaut : pochat.config.json à côté du script)
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectMcpServer, callMcpTool } from './mcp.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ----------------------------------------------------------- Config ------

const argv = process.argv.slice(2);
function argValue(flag, fallback = null) {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
}
function expandHome(p) {
  if (!p) return p;
  return p.startsWith('~') ? path.join(process.env.HOME || process.env.USERPROFILE || '', p.slice(1)) : p;
}

const VAULT = argValue('--vault') ? path.resolve(expandHome(argValue('--vault'))) : null;
if (!VAULT || !fs.existsSync(VAULT)) {
  console.error('Erreur : précisez un vault existant avec --vault "<chemin du vault Obsidian>"');
  process.exit(1);
}
const MODEL = argValue('--model', 'llama3.1:8b');
const EMBED_MODEL = argValue('--embed-model', 'nomic-embed-text');
const PORT = parseInt(argValue('--port', '8787'), 10);
const HOST = argValue('--host', '127.0.0.1');
const OLLAMA = argValue('--ollama', 'http://127.0.0.1:11434').replace(/\/$/, '');
const CONFIG_PATH = path.resolve(expandHome(argValue('--config', path.join(__dirname, 'pochat.config.json'))));
const INDEX_PATH = path.join(VAULT, '.pochat-index.json');
const TOP_K = 6;
const MAX_TOOL_ROUNDS = 8;

function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch { return {}; }
}
function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2));
}
let CONFIG = loadConfig();
CONFIG.mcpServers = CONFIG.mcpServers || {};
const RULES_DIR = path.resolve(expandHome(CONFIG.rulesDir || path.join(__dirname, 'rules')));
const SKILLS_DIR = path.resolve(expandHome(CONFIG.skillsDir || path.join(__dirname, 'skills')));
fs.mkdirSync(RULES_DIR, { recursive: true });
fs.mkdirSync(SKILLS_DIR, { recursive: true });

// ------------------------------------------------- Rules & Skills --------

function loadRules() {
  const rules = [];
  try {
    for (const f of fs.readdirSync(RULES_DIR).filter((x) => x.endsWith('.md')).sort()) {
      rules.push({ name: f, content: fs.readFileSync(path.join(RULES_DIR, f), 'utf8').trim() });
    }
  } catch {}
  return rules;
}

function parseFrontmatter(md) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(md);
  const meta = {};
  if (m) {
    for (const line of m[1].split('\n')) {
      const i = line.indexOf(':');
      if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
  }
  return meta;
}

function loadSkills() {
  const skills = [];
  try {
    for (const dir of fs.readdirSync(SKILLS_DIR, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const p = path.join(SKILLS_DIR, dir.name, 'SKILL.md');
      if (!fs.existsSync(p)) continue;
      const content = fs.readFileSync(p, 'utf8');
      const meta = parseFrontmatter(content);
      skills.push({
        id: dir.name,
        name: meta.name || dir.name,
        description: meta.description || '(pas de description)',
        content,
      });
    }
  } catch {}
  return skills;
}

// ------------------------------------------------ Registre MCP -----------

/** name → { status: 'connecté'|'erreur'|'connexion…', error, tools[], client, serverInfo, conf } */
const MCP = new Map();

function sanitizeToolName(s) {
  return String(s).replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 60);
}

async function connectOne(name) {
  const conf = CONFIG.mcpServers[name];
  if (!conf) return;
  const prev = MCP.get(name);
  if (prev && prev.client) { try { prev.client.stop(); } catch {} }
  MCP.set(name, { status: 'connexion…', error: null, tools: [], client: null, conf });
  try {
    const { client, tools, serverInfo } = await connectMcpServer(name, conf);
    MCP.set(name, { status: 'connecté', error: null, tools, client, serverInfo, conf });
    console.log('MCP "' + name + '" connecté — ' + tools.length + ' tool(s)' + (serverInfo ? ' (' + serverInfo.name + ')' : ''));
  } catch (e) {
    MCP.set(name, { status: 'erreur', error: String(e.message || e), tools: [], client: null, conf });
    console.log('MCP "' + name + '" : échec de connexion — ' + (e.message || e));
  }
}

async function connectAll() {
  await Promise.all(Object.keys(CONFIG.mcpServers).map(connectOne));
}

/** Construit la liste des tools au format Ollama + la table de routage. */
function buildTools() {
  const tools = [];
  const routing = new Map(); // nom aplati → { type:'mcp', server, tool } | { type:'skill' }
  for (const [server, entry] of MCP) {
    if (entry.status !== 'connecté') continue;
    for (const t of entry.tools) {
      const flat = sanitizeToolName(server) + '__' + sanitizeToolName(t.name);
      routing.set(flat, { type: 'mcp', server, tool: t.name });
      tools.push({
        type: 'function',
        function: {
          name: flat,
          description: ('[' + server + '] ' + (t.description || t.name)).slice(0, 1000),
          parameters: t.inputSchema || { type: 'object', properties: {} },
        },
      });
    }
  }
  const skills = loadSkills();
  if (skills.length) {
    routing.set('use_skill', { type: 'skill' });
    tools.push({
      type: 'function',
      function: {
        name: 'use_skill',
        description: "Charge le mode d'emploi complet d'une skill de l'équipe. À appeler dès qu'une skill du catalogue correspond à la demande, AVANT d'y répondre. Skills disponibles : " +
          skills.map((s) => s.id + ' (' + s.description.slice(0, 120) + ')').join(' ; '),
        parameters: {
          type: 'object',
          properties: { name: { type: 'string', description: 'Identifiant de la skill à charger' } },
          required: ['name'],
        },
      },
    });
  }
  return { tools, routing };
}

async function executeTool(routing, flatName, args, emit) {
  const route = routing.get(flatName);
  if (!route) return '(outil inconnu : ' + flatName + ')';
  if (route.type === 'skill') {
    const skill = loadSkills().find((s) => s.id === String(args && args.name || '').trim() || s.name === String(args && args.name || '').trim());
    return skill ? skill.content : '(skill introuvable — skills disponibles : ' + loadSkills().map((s) => s.id).join(', ') + ')';
  }
  const entry = MCP.get(route.server);
  if (!entry || entry.status !== 'connecté') return '(serveur MCP "' + route.server + '" non connecté)';
  try {
    const { text, isError } = await callMcpTool(entry.client, route.tool, args);
    return (isError ? 'ERREUR OUTIL : ' : '') + text.slice(0, 8000);
  } catch (e) {
    return 'ERREUR OUTIL : ' + (e.message || e);
  }
}

// ------------------------------------------------------- Indexation ------
// (RAG sur le vault — identique à la v1)

const SKIP = new Set(['.obsidian', '.trash', '.git', 'node_modules']);

function listMarkdownFiles(dir, acc = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
  for (const e of entries) {
    if (e.name.startsWith('.') || SKIP.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) listMarkdownFiles(p, acc);
    else if (e.isFile() && e.name.toLowerCase().endsWith('.md')) acc.push(p);
  }
  return acc;
}

function chunkFile(absPath) {
  let raw;
  try { raw = fs.readFileSync(absPath, 'utf8'); } catch { return []; }
  const rel = path.relative(VAULT, absPath);
  const title = path.basename(absPath, '.md');
  const sections = [];
  let heading = '';
  let buf = [];
  for (const line of raw.split('\n')) {
    const h = /^(#{1,4})\s+(.*)/.exec(line);
    if (h) {
      if (buf.join('\n').trim()) sections.push({ heading, text: buf.join('\n').trim() });
      heading = h[2].trim();
      buf = [];
    } else buf.push(line);
  }
  if (buf.join('\n').trim()) sections.push({ heading, text: buf.join('\n').trim() });
  const MAX = 1400, OVERLAP = 150;
  const chunks = [];
  for (const s of sections) {
    if (s.text.length <= MAX) chunks.push({ file: rel, title, heading: s.heading, text: s.text });
    else for (let i = 0; i < s.text.length; i += MAX - OVERLAP) chunks.push({ file: rel, title, heading: s.heading, text: s.text.slice(i, i + MAX) });
  }
  return chunks;
}

let INDEX = { mode: 'keyword', embedModel: null, files: {}, chunks: [], builtAt: null };
let IDF = null;

function tokenize(s) {
  return String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .split(/[^a-z0-9@#._-]+/).filter((t) => t.length > 1);
}

function buildIdf() {
  const df = new Map();
  for (const c of INDEX.chunks) {
    for (const t of new Set(tokenize(c.text + ' ' + c.title + ' ' + c.heading))) df.set(t, (df.get(t) || 0) + 1);
  }
  const n = INDEX.chunks.length || 1;
  IDF = new Map([...df.entries()].map(([t, d]) => [t, Math.log(1 + n / d)]));
}

async function ollamaJSON(route, body) {
  const r = await fetch(OLLAMA + route, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) throw new Error('Ollama ' + route + ' → HTTP ' + r.status + ' ' + (await r.text()).slice(0, 200));
  return r.json();
}

async function embedTexts(texts) {
  const out = [];
  for (let i = 0; i < texts.length; i += 16) {
    const j = await ollamaJSON('/api/embed', { model: EMBED_MODEL, input: texts.slice(i, i + 16) });
    if (!Array.isArray(j.embeddings)) throw new Error('réponse embeddings inattendue');
    out.push(...j.embeddings);
  }
  return out;
}

async function buildIndex(log = console.log) {
  const files = listMarkdownFiles(VAULT);
  const prevByFile = new Map();
  for (const c of INDEX.chunks) {
    if (!prevByFile.has(c.file)) prevByFile.set(c.file, []);
    prevByFile.get(c.file).push(c);
  }
  const newFiles = {};
  const newChunks = [];
  const toEmbed = [];
  for (const abs of files) {
    const rel = path.relative(VAULT, abs);
    const mtime = fs.statSync(abs).mtimeMs;
    newFiles[rel] = mtime;
    const unchanged = INDEX.files[rel] === mtime && INDEX.embedModel === EMBED_MODEL;
    if (unchanged && prevByFile.has(rel)) newChunks.push(...prevByFile.get(rel));
    else for (const c of chunkFile(abs)) { toEmbed.push(newChunks.length); newChunks.push(c); }
  }
  let mode = 'vector';
  if (toEmbed.length) {
    log('Indexation : ' + toEmbed.length + ' extrait(s) à vectoriser (' + files.length + ' notes)…');
    try {
      const vecs = await embedTexts(toEmbed.map((i) => {
        const c = newChunks[i];
        return c.title + ' — ' + c.heading + '\n' + c.text;
      }));
      toEmbed.forEach((idx, k) => { newChunks[idx].vec = vecs[k]; });
    } catch (e) {
      log('Embeddings indisponibles (' + e.message + ') → repli sur la recherche par mots-clés.');
      mode = 'keyword';
      for (const c of newChunks) delete c.vec;
    }
  }
  if (mode === 'vector' && newChunks.length && newChunks.every((c) => !c.vec)) mode = 'keyword';
  INDEX = { mode, embedModel: mode === 'vector' ? EMBED_MODEL : null, files: newFiles, chunks: newChunks, builtAt: new Date().toISOString() };
  IDF = null;
  try { fs.writeFileSync(INDEX_PATH, JSON.stringify(INDEX)); } catch {}
  log('Index prêt : ' + files.length + ' notes, ' + newChunks.length + ' extraits, mode ' + mode + '.');
}

function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

async function retrieve(question) {
  if (!INDEX.chunks.length) return [];
  if (INDEX.mode === 'vector') {
    try {
      const [qv] = await embedTexts([question]);
      return INDEX.chunks.filter((c) => c.vec)
        .map((c) => ({ c, score: cosine(qv, c.vec) }))
        .sort((a, b) => b.score - a.score).slice(0, TOP_K).map((x) => x.c);
    } catch {}
  }
  if (!IDF) buildIdf();
  const qTokens = tokenize(question);
  return INDEX.chunks.map((c) => {
    const set = new Set(tokenize(c.text + ' ' + c.title + ' ' + c.heading));
    let score = 0;
    for (const t of qTokens) if (set.has(t)) score += IDF.get(t) || 0;
    return { c, score };
  }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, TOP_K).map((x) => x.c);
}

// ---------------------------------------------------- System prompt ------

function buildSystemPrompt(chunks) {
  const parts = [];
  parts.push(
    "Tu es l'assistant local de l'équipe de développement. Tu réponds en français, de façon claire et accessible " +
    "à des profils non techniques (Product Owner, métier) comme techniques. " +
    "Appuie-toi en priorité sur les extraits de la base de connaissances fournis et sur les outils à ta disposition. " +
    "Si l'information demandée n'est ni dans les notes ni accessible via un outil, dis-le honnêtement plutôt que d'inventer."
  );
  const rules = loadRules();
  if (rules.length) {
    parts.push('--- RÈGLES DE L\'ÉQUIPE (à respecter dans toutes tes réponses) ---\n' +
      rules.map((r) => '## ' + r.name + '\n' + r.content).join('\n\n'));
  }
  const skills = loadSkills();
  if (skills.length) {
    parts.push('--- SKILLS DISPONIBLES ---\nSi une demande correspond à une de ces skills, appelle d\'abord l\'outil use_skill avec son identifiant pour charger son mode d\'emploi, puis suis-le.\n' +
      skills.map((s) => '- ' + s.id + ' : ' + s.description).join('\n'));
  }
  if (chunks.length) {
    parts.push('--- BASE DE CONNAISSANCES (extraits pertinents pour la question en cours) ---\n' +
      chunks.map((c, i) => '### Extrait ' + (i + 1) + ' — note "' + c.title + '"' + (c.heading ? ' (section : ' + c.heading + ')' : '') + '\n' + c.text).join('\n\n'));
  } else {
    parts.push('--- BASE DE CONNAISSANCES ---\nAucun extrait pertinent trouvé pour cette question.');
  }
  return parts.join('\n\n');
}

// ----------------------------------------------------------- Chat --------

/** Un round Ollama en streaming ; retourne { content, toolCalls } */
async function streamOllamaRound(messages, tools, emit) {
  const body = { model: MODEL, messages, stream: true };
  if (tools.length) body.tools = tools;
  const r = await fetch(OLLAMA + '/api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!r.ok || !r.body) {
    const errText = (await r.text()).slice(0, 300);
    if (/does not support tools/i.test(errText)) throw Object.assign(new Error(errText), { noTools: true });
    throw new Error('HTTP ' + r.status + ' — ' + errText);
  }
  let content = '';
  const toolCalls = [];
  let buffer = '';
  for await (const part of r.body) {
    buffer += Buffer.from(part).toString('utf8');
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      try {
        const j = JSON.parse(line);
        const m = j.message || {};
        if (m.content) { content += m.content; emit({ type: 'delta', content: m.content }); }
        if (Array.isArray(m.tool_calls)) toolCalls.push(...m.tool_calls);
      } catch {}
    }
  }
  return { content, toolCalls };
}

async function handleChat(req, res) {
  const body = await readBody(req);
  let payload;
  try { payload = JSON.parse(body); } catch { return sendJSON(res, 400, { error: 'JSON invalide' }); }
  const history = Array.isArray(payload.messages) ? payload.messages : [];
  const lastUser = [...history].reverse().find((m) => m.role === 'user');
  if (!lastUser) return sendJSON(res, 400, { error: 'aucun message utilisateur' });

  res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-cache' });
  const emit = (obj) => res.write(JSON.stringify(obj) + '\n');

  let chunks = [];
  try { chunks = await retrieve(lastUser.content); } catch {}
  emit({ type: 'sources', sources: chunks.map((c) => ({ file: c.file, title: c.title, heading: c.heading })) });

  let { tools, routing } = buildTools();
  const messages = [
    { role: 'system', content: buildSystemPrompt(chunks) },
    ...history.slice(-12).map((m) => ({ role: m.role, content: m.content })),
  ];

  try {
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      let result;
      try {
        result = await streamOllamaRound(messages, tools, emit);
      } catch (e) {
        if (e.noTools && tools.length) {
          emit({ type: 'notice', message: 'Le modèle "' + MODEL + '" ne supporte pas les outils (function calling) : réponses sans MCP/skills. Modèles compatibles : llama3.1, qwen2.5, mistral-nemo…' });
          tools = [];
          result = await streamOllamaRound(messages, tools, emit);
        } else throw e;
      }
      const { content, toolCalls } = result;
      if (!toolCalls.length) { emit({ type: 'done' }); return res.end(); }

      messages.push({ role: 'assistant', content, tool_calls: toolCalls });
      for (const tc of toolCalls) {
        const fname = tc.function && tc.function.name;
        const fargs = (tc.function && tc.function.arguments) || {};
        emit({ type: 'tool_call', name: fname, args: fargs });
        const output = await executeTool(routing, fname, fargs, emit);
        emit({ type: 'tool_result', name: fname, preview: output.slice(0, 300) });
        messages.push({ role: 'tool', tool_name: fname, content: output });
      }
    }
    emit({ type: 'notice', message: 'Limite de ' + MAX_TOOL_ROUNDS + ' tours d\'outils atteinte — réponse possiblement incomplète.' });
    emit({ type: 'done' });
  } catch (e) {
    emit({
      type: 'error',
      message: "Impossible de joindre Ollama (" + (e.message || e) + "). Vérifiez qu'Ollama est lancé et que le modèle \"" + MODEL + '" est installé (ollama pull ' + MODEL + ').',
    });
  }
  res.end();
}

// ----------------------------------------------------------- HTTP --------

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (d) => (data += d));
    req.on('end', () => resolve(data));
  });
}
function sendJSON(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function mcpList() {
  const out = [];
  for (const [name, e] of MCP) {
    out.push({
      name,
      type: e.conf && e.conf.url ? 'http' : 'stdio',
      target: e.conf ? (e.conf.url || (e.conf.command + ' ' + (e.conf.args || []).join(' '))) : '',
      status: e.status,
      error: e.error,
      tools: e.tools.map((t) => t.name),
    });
  }
  return out;
}

async function handleStatus(res) {
  let ollamaOk = false, models = [];
  try {
    const j = await ollamaJSON('/api/tags');
    ollamaOk = true;
    models = (j.models || []).map((m) => m.name);
  } catch {}
  sendJSON(res, 200, {
    ollama: ollamaOk,
    model: MODEL,
    modelInstalled: models.some((m) => m === MODEL || m.startsWith(MODEL + ':')),
    mode: INDEX.mode,
    notes: Object.keys(INDEX.files).length,
    chunks: INDEX.chunks.length,
    vault: VAULT,
    mcp: mcpList(),
    rules: loadRules().map((r) => r.name),
    skills: loadSkills().map((s) => ({ id: s.id, description: s.description })),
    dirs: { rules: RULES_DIR, skills: SKILLS_DIR, config: CONFIG_PATH },
  });
}

function safeName(s) { return String(s || '').trim().replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 60); }

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(path.join(__dirname, 'ui.html')));
    }
    if (req.method === 'GET' && req.url === '/api/status') return await handleStatus(res);
    if (req.method === 'POST' && req.url === '/api/chat') return await handleChat(req, res);
    if (req.method === 'POST' && req.url === '/api/reindex') {
      await buildIndex();
      return sendJSON(res, 200, { ok: true, notes: Object.keys(INDEX.files).length, chunks: INDEX.chunks.length, mode: INDEX.mode });
    }

    // ---- Gestion des serveurs MCP ----
    if (req.method === 'POST' && req.url === '/api/mcp/add') {
      const b = JSON.parse(await readBody(req));
      const name = safeName(b.name);
      if (!name) return sendJSON(res, 400, { error: 'nom requis' });
      let conf;
      if (b.type === 'http') {
        if (!/^https?:\/\//.test(b.url || '')) return sendJSON(res, 400, { error: 'URL http(s) requise' });
        conf = { url: b.url.trim() };
        if (b.authorization) conf.headers = { Authorization: b.authorization.trim() };
      } else {
        const parts = String(b.command || '').trim().split(/\s+/);
        if (!parts[0]) return sendJSON(res, 400, { error: 'commande requise' });
        conf = { command: parts[0], args: parts.slice(1) };
      }
      CONFIG.mcpServers[name] = conf;
      saveConfig(CONFIG);
      await connectOne(name);
      return sendJSON(res, 200, { ok: true, servers: mcpList() });
    }
    if (req.method === 'POST' && req.url === '/api/mcp/remove') {
      const b = JSON.parse(await readBody(req));
      const name = safeName(b.name);
      const e = MCP.get(name);
      if (e && e.client) { try { e.client.stop(); } catch {} }
      MCP.delete(name);
      delete CONFIG.mcpServers[name];
      saveConfig(CONFIG);
      return sendJSON(res, 200, { ok: true, servers: mcpList() });
    }
    if (req.method === 'POST' && req.url === '/api/mcp/reconnect') {
      const b = JSON.parse(await readBody(req));
      await connectOne(safeName(b.name));
      return sendJSON(res, 200, { ok: true, servers: mcpList() });
    }

    // ---- Rules & skills ----
    if (req.method === 'POST' && req.url === '/api/rules/add') {
      const b = JSON.parse(await readBody(req));
      const name = safeName(b.name).replace(/\.md$/i, '') + '.md';
      if (!b.content || !String(b.content).trim()) return sendJSON(res, 400, { error: 'contenu requis' });
      fs.writeFileSync(path.join(RULES_DIR, name), String(b.content).trim() + '\n');
      return sendJSON(res, 200, { ok: true, rules: loadRules().map((r) => r.name) });
    }
    if (req.method === 'POST' && req.url === '/api/rules/remove') {
      const b = JSON.parse(await readBody(req));
      const p = path.join(RULES_DIR, safeName(b.name));
      if (fs.existsSync(p)) fs.unlinkSync(p);
      return sendJSON(res, 200, { ok: true, rules: loadRules().map((r) => r.name) });
    }
    if (req.method === 'POST' && req.url === '/api/skills/add') {
      const b = JSON.parse(await readBody(req));
      const id = safeName(b.id);
      if (!id || !b.content) return sendJSON(res, 400, { error: 'id et contenu requis' });
      const dir = path.join(SKILLS_DIR, id);
      fs.mkdirSync(dir, { recursive: true });
      let content = String(b.content).trim();
      if (!content.startsWith('---')) {
        content = '---\nname: ' + id + '\ndescription: ' + (b.description || id) + '\n---\n\n' + content;
      }
      fs.writeFileSync(path.join(dir, 'SKILL.md'), content + '\n');
      return sendJSON(res, 200, { ok: true, skills: loadSkills().map((s) => ({ id: s.id, description: s.description })) });
    }
    if (req.method === 'POST' && req.url === '/api/skills/remove') {
      const b = JSON.parse(await readBody(req));
      const dir = path.join(SKILLS_DIR, safeName(b.id));
      if (fs.existsSync(path.join(dir, 'SKILL.md'))) fs.rmSync(dir, { recursive: true, force: true });
      return sendJSON(res, 200, { ok: true, skills: loadSkills().map((s) => ({ id: s.id, description: s.description })) });
    }

    res.writeHead(404); res.end('Not found');
  } catch (e) {
    try { sendJSON(res, 500, { error: String((e && e.message) || e) }); } catch {}
  }
});

// ------------------------------------------------------------ Boot -------

(async () => {
  console.log('po-chat v2 — vault : ' + VAULT);
  console.log('Config : ' + CONFIG_PATH + ' | rules : ' + RULES_DIR + ' | skills : ' + SKILLS_DIR);
  try { INDEX = JSON.parse(fs.readFileSync(INDEX_PATH, 'utf8')); } catch {}
  await buildIndex();
  await connectAll();
  server.listen(PORT, HOST, () => {
    console.log('\nChat disponible sur : http://' + (HOST === '0.0.0.0' ? 'localhost' : HOST) + ':' + PORT);
    console.log('Modèle : ' + MODEL + ' (chat, function calling requis pour les MCP) · ' + EMBED_MODEL + ' (recherche)');
    if (HOST === '0.0.0.0') console.log('Partagé sur le réseau local via http://<votre-ip>:' + PORT);
  });
})();
