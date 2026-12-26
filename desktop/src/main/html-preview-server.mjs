// 本地环回（127.0.0.1）HTML 预览服务：
// 1. 开发者机器上 .html 常关联到 VS Code / 编辑器，shell.openPath 与 file:// 会打开编辑器而不是默认浏览器；
//    http://127.0.0.1:<port>/... 走系统 http 协议处理器，跨平台 100% 拉起默认浏览器。
// 2. 同目录及子目录的相对 CSS / JS / 图片、ES Module（<script type="module">）与 fetch() 在 http:// 下可正常加载，
//    不会撞 file:// 的 null origin CORS 限制。
import http from 'node:http';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { assertArtifactPath } from './artifact-gate.mjs';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.wasm': 'application/wasm',
  '.xml': 'application/xml; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8'
};

const MAX_DIRS = 64;

export function createHtmlPreviewServer({ checkPath = assertArtifactPath } = {}) {
  let server = null;
  let port = 0;
  let starting = null;
  /** @type {Map<string, string>} token -> resolved dir */
  const tokenToDir = new Map();
  /** @type {Map<string, string>} resolved dir -> token */
  const dirToToken = new Map();

  function registerDir(dir) {
    const resolved = path.resolve(dir);
    const existing = dirToToken.get(resolved);
    if (existing) return existing;
    if (tokenToDir.size >= MAX_DIRS) {
      const oldest = tokenToDir.keys().next().value;
      const oldDir = tokenToDir.get(oldest);
      tokenToDir.delete(oldest);
      if (oldDir) dirToToken.delete(oldDir);
    }
    const token = randomBytes(16).toString('hex');
    tokenToDir.set(token, resolved);
    dirToToken.set(resolved, token);
    return token;
  }

  async function handleRequest(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }
    let pathname = '';
    try {
      pathname = decodeURIComponent(new URL(req.url || '/', 'http://127.0.0.1').pathname);
    } catch {
      res.writeHead(400);
      res.end('Bad Request');
      return;
    }
    if (pathname.includes('\0')) {
      res.writeHead(400);
      res.end('Bad Request');
      return;
    }
    const parts = pathname.replace(/^\/+/, '').split('/');
    const token = parts.shift();
    const rel = parts.join('/');
    const baseDir = token ? tokenToDir.get(token) : null;
    if (!baseDir || !rel) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    const target = path.resolve(baseDir, rel);
    const relative = path.relative(baseDir, target);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    const gate = checkPath(target);
    if (!gate.ok) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    try {
      const st = await stat(gate.path);
      if (!st.isFile()) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      const ext = path.extname(gate.path).toLowerCase();
      const headers = {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      };
      if (req.method === 'HEAD') {
        res.writeHead(200, { ...headers, 'Content-Length': String(st.size) });
        res.end();
        return;
      }
      const data = await readFile(gate.path);
      res.writeHead(200, { ...headers, 'Content-Length': String(data.length) });
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end('Not Found');
    }
  }

  async function ensureStarted() {
    if (server && port) return port;
    if (starting) return starting;
    starting = new Promise((resolve, reject) => {
      const s = http.createServer((req, res) => { void handleRequest(req, res); });
      s.once('error', (err) => { starting = null; reject(err); });
      s.listen(0, '127.0.0.1', () => {
        server = s;
        const addr = s.address();
        port = typeof addr === 'object' && addr ? addr.port : 0;
        s.unref?.();
        starting = null;
        resolve(port);
      });
    });
    return starting;
  }

  async function urlFor(filePath) {
    const abs = path.resolve(String(filePath || ''));
    const p = await ensureStarted();
    const token = registerDir(path.dirname(abs));
    const file = encodeURIComponent(path.basename(abs));
    return `http://127.0.0.1:${p}/${token}/${file}`;
  }

  async function close() {
    tokenToDir.clear();
    dirToToken.clear();
    if (!server) return;
    const s = server;
    server = null;
    port = 0;
    await new Promise((resolve) => s.close(() => resolve()));
  }

  return { urlFor, close };
}
