/**
 * mcp.mjs — Client MCP minimaliste (zéro dépendance)
 * Supporte les transports :
 *   - stdio : serveurs locaux lancés par commande (npx, uvx, docker, node…)
 *   - http  : serveurs distants Streamable HTTP (avec headers optionnels)
 * Implémente : initialize, notifications/initialized, tools/list, tools/call.
 */

import { spawn } from 'node:child_process';

const PROTOCOL_VERSION = '2025-03-26';
const IS_WIN = process.platform === 'win32';

// ------------------------------------------------------------ stdio ------

export class StdioMcpClient {
  constructor(name, { command, args = [], env = {} }) {
    this.name = name;
    this.command = command;
    this.args = args;
    this.env = env;
    this.nextId = 1;
    this.pending = new Map();
    this.child = null;
    this.stderrTail = '';
    this.closed = false;
  }

  async start() {
    this.child = spawn(this.command, this.args, {
      env: { ...process.env, ...this.env },
      shell: IS_WIN,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buf = '';
    this.child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try { this._onMessage(JSON.parse(line)); } catch {}
      }
    });
    this.child.stderr.on('data', (d) => {
      this.stderrTail = (this.stderrTail + d.toString('utf8')).slice(-2000);
    });
    this.child.on('close', () => {
      this.closed = true;
      for (const [, p] of this.pending) p.reject(new Error('serveur MCP arrêté (' + this.stderrTail.split('\n').filter(Boolean).pop() + ')'));
      this.pending.clear();
    });
    this.child.on('error', (e) => {
      this.closed = true;
      for (const [, p] of this.pending) p.reject(e);
      this.pending.clear();
    });
    // petite attente pour laisser le process démarrer (ou échouer immédiatement)
    await new Promise((r) => setTimeout(r, 300));
    if (this.closed || this.child.exitCode !== null) {
      throw new Error('la commande "' + this.command + '" a échoué' + (this.stderrTail ? ' — ' + this.stderrTail.split('\n').filter(Boolean).pop() : ''));
    }
  }

  _onMessage(msg) {
    if (msg.id !== undefined && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message || 'erreur MCP'));
      else p.resolve(msg.result);
    }
    // les requêtes entrantes du serveur (sampling, etc.) ne sont pas supportées en v1
  }

  _send(obj) {
    if (!this.child || this.closed) throw new Error('serveur MCP non démarré');
    this.child.stdin.write(JSON.stringify(obj) + '\n');
  }

  request(method, params = {}, timeoutMs = 60000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('timeout MCP (' + method + ')'));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      try { this._send({ jsonrpc: '2.0', id, method, params }); }
      catch (e) { clearTimeout(timer); this.pending.delete(id); reject(e); }
    });
  }

  notify(method, params = {}) {
    try { this._send({ jsonrpc: '2.0', method, params }); } catch {}
  }

  stop() {
    try { this.child && this.child.kill(); } catch {}
    this.closed = true;
  }
}

// ------------------------------------------------------------- http ------

export class HttpMcpClient {
  constructor(name, { url, headers = {} }) {
    this.name = name;
    this.url = url;
    this.headers = headers;
    this.nextId = 1;
    this.sessionId = null;
  }

  async start() { /* rien à démarrer : requêtes HTTP à la demande */ }

  async _post(body, timeoutMs = 60000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...this.headers,
      };
      if (this.sessionId) headers['mcp-session-id'] = this.sessionId;
      const res = await fetch(this.url, { method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal });
      const sid = res.headers.get('mcp-session-id');
      if (sid) this.sessionId = sid;
      return res;
    } finally {
      clearTimeout(timer);
    }
  }

  async request(method, params = {}, timeoutMs = 60000) {
    const id = this.nextId++;
    const res = await this._post({ jsonrpc: '2.0', id, method, params }, timeoutMs);
    if (!res.ok) throw new Error('HTTP ' + res.status + ' — ' + (await res.text()).slice(0, 200));
    const ctype = res.headers.get('content-type') || '';
    if (ctype.includes('text/event-stream')) {
      // lire le flux SSE jusqu'au message portant notre id
      let buf = '';
      for await (const chunk of res.body) {
        buf += Buffer.from(chunk).toString('utf8');
        for (const raw of buf.split('\n')) {
          const line = raw.trim();
          if (!line.startsWith('data:')) continue;
          try {
            const msg = JSON.parse(line.slice(5).trim());
            if (msg.id === id) {
              if (msg.error) throw new Error(msg.error.message || 'erreur MCP');
              return msg.result;
            }
          } catch (e) { if (e.message !== 'Unexpected end of JSON input') { if (String(e.message).includes('erreur MCP') || msgIsFatal(e)) throw e; } }
        }
      }
      throw new Error('réponse SSE sans résultat pour ' + method);
    }
    const j = await res.json();
    if (j.error) throw new Error(j.error.message || 'erreur MCP');
    return j.result;
  }

  notify(method, params = {}) {
    this._post({ jsonrpc: '2.0', method, params }).catch(() => {});
  }

  stop() { /* stateless */ }
}

function msgIsFatal(e) { return e instanceof Error && !String(e.message).startsWith('Unexpected token'); }

// ------------------------------------------------------ connexion --------

/**
 * Connecte un serveur MCP à partir de sa config { command, args, env } ou { url, headers }.
 * Retourne { client, serverInfo, tools }.
 */
export async function connectMcpServer(name, conf) {
  const client = conf.url
    ? new HttpMcpClient(name, conf)
    : new StdioMcpClient(name, conf);
  await client.start();
  const init = await client.request('initialize', {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'po-chat', version: '2.0.0' },
  }, 20000);
  client.notify('notifications/initialized', {});
  const list = await client.request('tools/list', {}, 20000);
  return { client, serverInfo: init && init.serverInfo, tools: (list && list.tools) || [] };
}

/** Appelle un tool et aplatit le résultat en texte. */
export async function callMcpTool(client, toolName, args, timeoutMs = 120000) {
  const result = await client.request('tools/call', { name: toolName, arguments: args || {} }, timeoutMs);
  const parts = [];
  for (const c of (result && result.content) || []) {
    if (c.type === 'text') parts.push(c.text);
    else if (c.type === 'resource' && c.resource && c.resource.text) parts.push(c.resource.text);
    else parts.push('[' + c.type + ' non affichable]');
  }
  const text = parts.join('\n').trim() || '(résultat vide)';
  return { text, isError: Boolean(result && result.isError) };
}
