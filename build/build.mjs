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
  const matches = [...text.matchAll(/\bmeta\s*:\s*\{([\s\S]*?)\}/g)];
  for (let i = matches.length - 1; i >= 0; i -= 1) {
    const block = matches[i][1];
    const key = String(readField(block, 'key') || '').trim();
    const name = String(readField(block, 'name') || '').trim();
    const type = String(readField(block, 'type') || '').trim();
    if (key && name) {
      return { key, name, type: type || '3' };
    }
  }
  return { key: '', name: '', type: '' };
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
    const text = buffer.toString('utf8');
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
    const revision = crypto.createHash('sha256').update(buffer).digest('hex').slice(0, 16);
    sources.push({ key: meta.key, type, name: meta.name, filename: fileName, revision });
  }
  return sources;
}

function generateEntry(sources) {
  const imports = sources.map(
    (s, i) => `import spider_${i} from ${JSON.stringify(`../${s.filename}`)};`
  );
  const list = sources.map((_, i) => `spider_${i}`).join(', ');

  return `import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import fastify from 'fastify';
${imports.join('\n')}

const SPIDERS = [${list}];
const SPIDER_PREFIX = '/spider';
let server = null;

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

function buildSites() {
  return SPIDERS.map((spider) => ({
    key: spider.meta.key,
    name: spider.meta.name,
    type: spider.meta.type,
    api: \`\${SPIDER_PREFIX}/\${spider.meta.key}/\${spider.meta.type}\`,
    searchable: 1,
    quickSearch: 1,
    filterable: 1,
  }));
}

async function router(instance) {
  for (const spider of SPIDERS) {
    const prefix = \`\${SPIDER_PREFIX}/\${spider.meta.key}/\${spider.meta.type}\`;
    instance.register(spider.api, { prefix });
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

    fs.writeFileSync(path.join(DIST_DIR, 'index.json'), `${JSON.stringify(sources, null, 2)}\n`, 'utf8');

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
