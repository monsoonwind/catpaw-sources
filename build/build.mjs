#!/usr/bin/env node

/**
 * 扫描仓库根目录的 *.js 单文件猫源，生成：
 *   - build/dist/index.js
 *   - build/dist/index.js.md5
 *   - build/dist/index.config.js
 *   - build/dist/index.config.js.md5
 *   - build/dist/index.json
 *
 * 目标：产出的 index.js 兼容 CatPawPlay / CatPawOpen「外部猫源」vm 沙箱与 Node 运行时。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const BUILD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(BUILD_DIR, '..');
const DIST_DIR = path.join(BUILD_DIR, 'dist');
const GENERATED_ENTRY = path.join(BUILD_DIR, '.entry.generated.mjs');
const MAX_BYTES = 5 * 1024 * 1024;

function isValidSourceFileName(name) {
  return (
    typeof name === 'string' &&
    Boolean(name) &&
    name === name.trim() &&
    !/[\\/\x00-\x1f\x7f]/.test(name) &&
    !/[. ]$/.test(name) &&
    !/[:*?"<>|]/.test(name) &&
    /^[^.].*\.js$/i.test(name)
  );
}

function readField(block, field) {
  const quoted = new RegExp(
    `(?:^|[,{\\s])["'\`]?${field}["'\`]?\\s*:\\s*(?:"([^"]*)"|'([^']*)'|\`([^\`]*)\`)`
  ).exec(block);
  if (quoted) return quoted[1] ?? quoted[2] ?? quoted[3] ?? '';
  const bare = new RegExp(
    `(?:^|[,{\\s])["'\`]?${field}["'\`]?\\s*:\\s*(-?\\d+|[A-Za-z_$][\\w$-]*)`
  ).exec(block);
  return bare ? bare[1] : '';
}

function extractMeta(text) {
  const matches = [...text.matchAll(/\bmeta\s*[:=]\s*\{([\s\S]*?)\}/g)];
  for (let i = matches.length - 1; i >= 0; i -= 1) {
    const block = matches[i][1];
    let key = String(readField(block, 'key') || '').trim();
    const name = String(readField(block, 'name') || '').trim();
    const type = String(readField(block, 'type') || '').trim();
    if (key && /^[A-Za-z_$][\w$]*$/.test(key)) {
      const varMatch = new RegExp(`\\b(?:const|let|var)\\s+${key}\\s*=\\s*["'\`]([^"'\`]+)["'\`]`).exec(text);
      if (varMatch) key = varMatch[1].trim();
    }
    if (key && name) {
      const format = Number(type) === 4 || /module\.exports\s*=\s*async/.test(text) ? 't4' : 'catpaw';
      return { key, name, type: type || '3', format };
    }
  }
  return { key: '', name: '', type: '', format: 'catpaw' };
}

function scanSources() {
  const dirents = fs.readdirSync(REPO_ROOT, { withFileTypes: true });
  const files = dirents
    .filter((d) => d.isFile() && isValidSourceFileName(d.name))
    .map((d) => d.name)
    .sort((a, b) => a.localeCompare(b, 'zh-CN'));

  const sources = [];
  const seenKeys = new Set();

  for (const fileName of files) {
    const fullPath = path.join(REPO_ROOT, fileName);
    const buffer = fs.readFileSync(fullPath);
    if (!buffer.length || buffer.length > MAX_BYTES || buffer.includes(0)) {
      console.warn(`[跳过] ${fileName}`);
      continue;
    }
    const rawText = buffer.toString('utf8');
    const text = rawText.includes('\r') ? rawText.replace(/\r\n?/g, '\n') : rawText;
    const lfBuffer = rawText === text ? buffer : Buffer.from(text, 'utf8');
    const meta = extractMeta(text);
    const type = Number(meta.type || '3');
    if (!/^[a-z0-9_-]{2,32}$/.test(meta.key)) {
      throw new Error(`${fileName} 的 meta.key 不合法：${meta.key || '(空)'}`);
    }
    if (!meta.name) {
      throw new Error(`${fileName} 的 meta.name 不能为空`);
    }
    if (seenKeys.has(meta.key)) {
      throw new Error(`发现重复 meta.key：${meta.key}（文件 ${fileName}）`);
    }
    seenKeys.add(meta.key);
    const revision = crypto.createHash('sha256').update(lfBuffer).digest('hex').slice(0, 16);
    sources.push({ key: meta.key, type, name: meta.name, filename: fileName, revision, format: meta.format });
  }
  return sources;
}

function generateEntry(sources) {
  const imports = sources.map(
    (s, i) => `import rawSpider_${i} from ${JSON.stringify(`../${s.filename}`)};`
  );
  const registrations = sources.map(
    (s, i) => `  { entry: rawSpider_${i}, fallback: ${JSON.stringify({ key: s.key, name: s.name, type: s.type, format: s.format })} }`
  );

  return `import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import zlib from 'node:zlib';
import fastify from 'fastify';
${imports.join('\n')}

function createSandboxHeaders(init) {
  const map = new Map();
  const set = (key, value) => {
    const k = String(key || '').toLowerCase();
    if (!k) return;
    if (Array.isArray(value)) {
      map.set(k, value.map((v) => String(v)));
    } else if (value !== undefined && value !== null) {
      map.set(k, [String(value)]);
    }
  };
  if (init) {
    if (typeof init.forEach === 'function' && !(init instanceof Map)) {
      init.forEach((v, k) => set(k, v));
    } else if (Array.isArray(init)) {
      for (const pair of init) if (Array.isArray(pair) && pair.length >= 2) set(pair[0], pair[1]);
    } else if (typeof init === 'object') {
      for (const [k, v] of Object.entries(init)) set(k, v);
    }
  }
  return {
    get(name) {
      const vals = map.get(String(name || '').toLowerCase());
      return vals && vals.length ? vals.join(', ') : null;
    },
    getSetCookie() {
      const vals = map.get('set-cookie');
      return vals ? [...vals] : [];
    },
    has(name) {
      return map.has(String(name || '').toLowerCase());
    },
    set(name, value) {
      set(name, value);
    },
    delete(name) {
      map.delete(String(name || '').toLowerCase());
    },
    forEach(cb) {
      for (const [k, vals] of map.entries()) cb(vals.join(', '), k, this);
    },
    entries() {
      return Array.from(map.entries(), ([k, vals]) => [k, vals.join(', ')])[Symbol.iterator]();
    },
    [Symbol.iterator]() {
      return this.entries();
    },
  };
}

function installFetchPolyfill() {
  if (typeof globalThis.AbortSignal === 'function' && typeof globalThis.AbortSignal.timeout !== 'function') {
    globalThis.AbortSignal.timeout = (ms) => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(new Error('The operation was aborted due to timeout')), ms);
      if (timer && typeof timer.unref === 'function') timer.unref();
      return ctrl.signal;
    };
  }
  if (typeof globalThis.Headers !== 'function') {
    globalThis.Headers = function Headers(init) {
      return createSandboxHeaders(init);
    };
  }
  if (typeof globalThis.fetch === 'function') return;

  const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

  const toPlainHeaders = (headersInit) => {
    const out = {};
    if (!headersInit) return out;
    if (typeof headersInit.forEach === 'function') {
      headersInit.forEach((v, k) => {
        out[String(k)] = String(v);
      });
    } else if (Array.isArray(headersInit)) {
      for (const pair of headersInit) {
        if (Array.isArray(pair) && pair.length >= 2) out[String(pair[0])] = String(pair[1]);
      }
    } else if (typeof headersInit === 'object') {
      for (const [k, v] of Object.entries(headersInit)) {
        if (v !== undefined && v !== null) out[k] = String(v);
      }
    }
    return out;
  };

  const normalizeBody = (body) => {
    if (body === undefined || body === null) return null;
    if (typeof body === 'string') return Buffer.from(body, 'utf8');
    if (Buffer.isBuffer(body)) return body;
    if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    if (body instanceof ArrayBuffer) return Buffer.from(body);
    if (typeof URLSearchParams === 'function' && body instanceof URLSearchParams) {
      return Buffer.from(body.toString(), 'utf8');
    }
    return Buffer.from(String(body), 'utf8');
  };

  const decompressBuffer = (buf, encoding) => {
    const enc = String(encoding || '').toLowerCase().trim();
    if (!buf.length || !enc || enc === 'identity') return buf;
    try {
      if (enc.includes('br') && typeof zlib.brotliDecompressSync === 'function') {
        return zlib.brotliDecompressSync(buf);
      }
      if (enc.includes('gzip') || enc.includes('x-gzip')) {
        return zlib.gunzipSync(buf);
      }
      if (enc.includes('deflate')) {
        try {
          return zlib.inflateSync(buf);
        } catch {
          return zlib.inflateRawSync(buf);
        }
      }
    } catch {}
    return buf;
  };

  const doRequest = (targetUrl, options = {}, redirectCount = 0) =>
    new Promise((resolve, reject) => {
      let parsed;
      try {
        parsed = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl));
      } catch (err) {
        reject(err);
        return;
      }
      if (!['http:', 'https:'].includes(parsed.protocol)) {
        reject(new Error('Unsupported protocol: ' + parsed.protocol));
        return;
      }
      const method = String(options.method || 'GET').toUpperCase();
      const headers = toPlainHeaders(options.headers);
      const bodyBuf = method === 'GET' || method === 'HEAD' ? null : normalizeBody(options.body);
      if (bodyBuf && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
        headers['Content-Length'] = String(bodyBuf.length);
      }
      if (!Object.keys(headers).some((k) => k.toLowerCase() === 'accept-encoding')) {
        headers['Accept-Encoding'] = 'gzip, deflate, br';
      }

      const signal = options.signal;
      if (signal && signal.aborted) {
        reject(signal.reason || new Error('The operation was aborted'));
        return;
      }

      const mod = parsed.protocol === 'https:' ? https : http;
      let settled = false;
      let req = null;

      const onAbort = () => {
        if (settled) return;
        settled = true;
        if (req) req.destroy();
        reject((signal && signal.reason) || new Error('The operation was aborted'));
      };
      const cleanup = () => {
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
      };
      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      req = mod.request(
        parsed,
        { method, headers },
        (res) => {
          const status = res.statusCode || 0;
          const location = res.headers.location;
          const redirectMode = options.redirect || 'follow';
          if (location && REDIRECT_STATUS.has(status) && redirectMode !== 'manual') {
            res.resume();
            cleanup();
            if (redirectCount >= 10) {
              settled = true;
              reject(new Error('Too many redirects'));
              return;
            }
            const nextUrl = new URL(location, parsed);
            const nextOpts = { ...options };
            if (status === 303 || ((status === 301 || status === 302) && method === 'POST')) {
              nextOpts.method = 'GET';
              delete nextOpts.body;
            }
            settled = true;
            doRequest(nextUrl, nextOpts, redirectCount + 1).then(resolve, reject);
            return;
          }

          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('error', (err) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(err);
          });
          res.on('end', () => {
            if (settled) return;
            settled = true;
            cleanup();
            const rawBuf = Buffer.concat(chunks);
            const dataBuf = decompressBuffer(rawBuf, res.headers['content-encoding']);
            const respHeaders = createSandboxHeaders(res.headers);
            let used = false;
            const consume = () => {
              if (used) throw new TypeError('Body has already been consumed.');
              used = true;
              return dataBuf;
            };
            resolve({
              ok: status >= 200 && status < 300,
              status,
              statusText: res.statusMessage || '',
              url: parsed.toString(),
              redirected: redirectCount > 0,
              headers: respHeaders,
              async arrayBuffer() {
                const b = consume();
                return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
              },
              async text() {
                return consume().toString('utf8');
              },
              async json() {
                return JSON.parse(consume().toString('utf8'));
              },
            });
          });
        }
      );

      req.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      });

      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });

  globalThis.fetch = (input, init) => {
    const url = input && typeof input === 'object' && !(input instanceof URL) && input.url ? input.url : input;
    return doRequest(url, init);
  };
}

installFetchPolyfill();

const RAW_SPIDERS = [
${registrations.join(',\n')}
];
const SPIDER_PREFIX = '/spider';
let server = null;
let loadedSites = [];

function createSafeDb() {
  const baseDir = process.env.NODE_PATH || '';
  const dbFile = baseDir ? path.join(baseDir, 'db.json') : '';
  let data = {};
  if (dbFile) {
    try {
      if (fs.existsSync(dbFile)) {
        const parsed = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed;
      }
    } catch {}
  }
  const splitKey = (key) => String(key || '').split('/').filter(Boolean);
  const save = () => {
    if (!dbFile) return;
    try {
      fs.mkdirSync(baseDir, { recursive: true });
      fs.writeFileSync(dbFile, JSON.stringify(data, null, 2), 'utf8');
    } catch {}
  };
  return {
    async getData(key) {
      let cur = data;
      for (const seg of splitKey(key)) {
        if (cur === null || cur === undefined || typeof cur !== 'object' || !(seg in cur)) {
          throw new Error('Can\\'t find dataPath: ' + key);
        }
        cur = cur[seg];
      }
      return cur;
    },
    async getObjectDefault(key, defaultValue = {}) {
      try {
        const val = await this.getData(key);
        return val === undefined ? defaultValue : val;
      } catch {
        return defaultValue;
      }
    },
    async push(key, value, override = true) {
      const segs = splitKey(key);
      if (segs.length === 0) {
        data = override ? value : { ...data, ...value };
        save();
        return;
      }
      let cur = data;
      for (let i = 0; i < segs.length - 1; i += 1) {
        const seg = segs[i];
        if (!cur[seg] || typeof cur[seg] !== 'object') cur[seg] = {};
        cur = cur[seg];
      }
      const last = segs[segs.length - 1];
      if (!override && cur[last] && typeof cur[last] === 'object' && value && typeof value === 'object') {
        cur[last] = { ...cur[last], ...value };
      } else {
        cur[last] = value;
      }
      save();
    },
    async delete(key) {
      const segs = splitKey(key);
      if (segs.length === 0) {
        data = {};
        save();
        return;
      }
      let cur = data;
      for (let i = 0; i < segs.length - 1; i += 1) {
        const seg = segs[i];
        if (!cur || typeof cur !== 'object' || !(seg in cur)) return;
        cur = cur[seg];
      }
      delete cur[segs[segs.length - 1]];
      save();
    },
    async save() { save(); },
    async reload() {},
  };
}

function createServerFactory() {
  if (typeof catServerFactory === 'function') {
    return catServerFactory;
  }
  if (typeof globalThis.catServerFactory === 'function') {
    return globalThis.catServerFactory;
  }
  return (handler) => http.createServer((req, res) => handler(req, res));
}

async function registerEntry(instance, item) {
  const { entry, fallback } = item;
  const target = typeof entry === 'function' ? entry : (entry && typeof entry.default === 'function' ? entry.default : null);

  if (target) {
    // Fastify T4 源（module.exports = async (app, opt) => { app.get(api, handler); opt.sites.push(meta); }）
    const routes = new Map();
    const opt = { sites: [], ext: {} };
    const fakeApp = {
      log: instance.log,
      get(routePath, handler) { routes.set(routePath, handler); },
      post() {},
    };
    await target(fakeApp, opt);
    const meta = opt.sites[0] || fallback;
    const apiPath = meta.api || [...routes.keys()][0];
    const handler = routes.get(apiPath);
    if (!handler) return;

    // 同时保留原始 GET 路由兼容 T4 访问
    if (apiPath) {
      instance.get(apiPath, handler);
    }

    const prefix = \`\${SPIDER_PREFIX}/\${meta.key}/3\`;
    const invokeT4 = async (query) => {
      const fakeReq = { query, headers: {}, params: {}, body: {} };
      return await handler(fakeReq);
    };

    instance.register(async (sub) => {
      sub.post('/init', async () => ({}));
      sub.post('/home', async (req) => await invokeT4({ filter: req.body?.filter ?? false }));
      sub.post('/category', async (req) => {
        const body = req.body || {};
        const filtersObj =
          body.filters && typeof body.filters === 'object' && !Array.isArray(body.filters)
            ? body.filters
            : {};
        const jsonStr = JSON.stringify(filtersObj);
        const extB64 =
          Object.keys(filtersObj).length > 0
            ? Buffer.from(jsonStr, 'utf8').toString('base64')
            : '';
        return await invokeT4({
          ac: 'detail',
          t: body.id !== undefined ? String(body.id) : '',
          pg: String(body.page || 1),
          filter: body.filter ?? false,
          extend: jsonStr,
          ...(extB64 ? { ext: extB64 } : {}),
        });
      });
      sub.post('/detail', async (req) => {
        const body = req.body || {};
        const ids = Array.isArray(body.id) ? body.id.join(',') : String(body.id ?? '');
        return await invokeT4({ ac: 'detail', ids });
      });
      sub.post('/play', async (req) => {
        const body = req.body || {};
        return await invokeT4({
          flag: body.flag !== undefined ? String(body.flag) : '',
          play: body.id !== undefined ? String(body.id) : '',
          parser: body.parser !== undefined ? String(body.parser) : '',
        });
      });
      sub.post('/search', async (req) => {
        const body = req.body || {};
        return await invokeT4({
          wd: body.wd !== undefined ? String(body.wd) : '',
          pg: String(body.page || 1),
          quick: body.quick ? 'true' : '',
        });
      });
    }, { prefix });

    loadedSites.push({
      key: meta.key,
      name: meta.name,
      type: 3,
      api: prefix,
      searchable: meta.searchable ?? 1,
      quickSearch: meta.quickSearch ?? 1,
      filterable: meta.filterable ?? 1,
    });
    return;
  }

  const spider = entry && entry.meta && entry.api ? entry : (entry && entry.default ? entry.default : null);
  if (!spider || !spider.meta || !spider.api) return;
  const prefix = \`\${SPIDER_PREFIX}/\${spider.meta.key}/\${spider.meta.type}\`;
  instance.register(spider.api, { prefix });
  loadedSites.push({
    key: spider.meta.key,
    name: spider.meta.name,
    type: spider.meta.type,
    api: prefix,
    searchable: 1,
    quickSearch: 1,
    filterable: 1,
  });
}

function buildSites() {
  return loadedSites;
}

async function router(instance) {
  loadedSites = [];
  for (const item of RAW_SPIDERS) {
    try {
      await registerEntry(instance, item);
    } catch (err) {
      console.error('[register failed]', item.fallback?.name || item.fallback?.key, err?.message || err);
    }
  }

  instance.get('/check', async () => ({ run: !instance.stop }));

  instance.get('/config', async () => ({
    video: {
      sites: buildSites(),
    },
    read: { sites: [] },
    comic: { sites: [] },
    music: { sites: [] },
    pan: { sites: [] },
    color: [],
  }));

  instance.get('/full-config', async () => ({
    video: {
      sites: buildSites(),
    },
  }));
}

export async function start(config = {}) {
  if (server) {
    await stop();
  }
  const instance = fastify({
    serverFactory: createServerFactory(),
    forceCloseConnections: true,
    logger: false,
    routerOptions: {
      caseSensitive: false,
      maxParamLength: 10240,
    },
  });

  instance.address = function address() {
    const info = this.server.address();
    if (!info || typeof info === 'string') return { address: '127.0.0.1', port: 0, url: '', dynamic: '' };
    const host = info.address === '0.0.0.0' || info.address === '::' ? '127.0.0.1' : info.address;
    const url = \`http://\${host}:\${info.port}\`;
    return { ...info, url, dynamic: url };
  };

  instance.messageToDart = async (data) => {
    try {
      if (typeof messageToDart === 'function') return await messageToDart(data);
      if (typeof globalThis.messageToDart === 'function') return await globalThis.messageToDart(data);
    } catch {}
    return null;
  };

  instance.addHook('onError', async (_req, _reply, error) => {
    if (!error.statusCode) error.statusCode = 500;
    return error;
  });

  instance.stop = false;
  instance.config = config || {};
  instance.db = createSafeDb();
  await instance.register(router);

  const port = Number(process.env.DEV_HTTP_PORT || 0);
  await instance.listen({ port, host: '127.0.0.1' });
  server = instance;
  return instance;
}

export async function stop() {
  const current = server;
  server = null;
  if (!current) return;
  current.stop = true;
  try {
    await current.close();
  } catch {}
}

export default { start, stop };
`;
}

function md5Hex(buffer) {
  return crypto.createHash('md5').update(buffer).digest('hex');
}

async function main() {
  const sources = scanSources();
  if (sources.length === 0) {
    throw new Error('根目录未找到任何有效的 .js 猫源');
  }

  console.log(`发现 ${sources.length} 个猫源：`);
  for (const s of sources) {
    console.log(`  - ${s.name}（key=${s.key}，type=${s.type}，file=${s.filename}，rev=${s.revision}）`);
  }

  fs.rmSync(DIST_DIR, { recursive: true, force: true });
  fs.mkdirSync(DIST_DIR, { recursive: true });
  fs.writeFileSync(GENERATED_ENTRY, generateEntry(sources), 'utf8');

  try {
    const outFile = path.join(DIST_DIR, 'index.js');
    await esbuild.build({
      entryPoints: [GENERATED_ENTRY],
      outfile: outFile,
      bundle: true,
      minify: true,
      format: 'cjs',
      platform: 'node',
      target: 'node18',
      nodePaths: [path.join(BUILD_DIR, 'node_modules')],
      define: {
        'import.meta.url': '__catpawImportMetaUrl',
      },
      banner: {
        js: "var __catpawImportMetaUrl = (typeof import_meta_url_shim === 'string' && import_meta_url_shim) || (typeof __filename === 'string' ? require('node:url').pathToFileURL(__filename).href : '');",
      },
    });

    const jsBuf = fs.readFileSync(outFile);
    const jsMd5 = md5Hex(jsBuf);
    fs.writeFileSync(path.join(DIST_DIR, 'index.js.md5'), jsMd5, 'utf8');

    const configContent = 'module.exports = {};\n';
    const cfgFile = path.join(DIST_DIR, 'index.config.js');
    fs.writeFileSync(cfgFile, configContent, 'utf8');
    const cfgMd5 = md5Hex(Buffer.from(configContent, 'utf8'));
    fs.writeFileSync(path.join(DIST_DIR, 'index.config.js.md5'), cfgMd5, 'utf8');

    fs.writeFileSync(
      path.join(DIST_DIR, 'index.json'),
      `${JSON.stringify(sources.map(({ format: _f, ...rest }) => rest), null, 2)}\n`,
      'utf8'
    );

    console.log(`\n构建完成：`);
    console.log(`  index.js         ${(jsBuf.length / 1024).toFixed(1)} KB (md5=${jsMd5})`);
    console.log(`  index.config.js  ${configContent.length} B (md5=${cfgMd5})`);
    console.log(`  index.json       ${sources.length} 项`);
  } finally {
    fs.rmSync(GENERATED_ENTRY, { force: true });
  }
}

main().catch((error) => {
  console.error('构建失败:', error);
  process.exit(1);
});
