/**
 * [优]未来4K - Fastify T4 源
 * ============================================================================
 * 由 Python 站源 未来4K.py 适配为 T4（路由协议对齐 华数.js / 独播库.js 模版）
 *
 * 站型：苹果 CMS 的 JSON 接口（夸克源 /provide/vod/from/kl/）
 *  - 列表/搜索/详情：{base}/provide/vod/from/kl/?ac=detail&t=<tid>&pg=<pg>&wd=<key>&ids=<id>
 *  - 播放：m3u8/mp4 直链、`kl-<base64>` 夸克转码链，或走解析接口还原
 *  - 解析：http://110.42.66.100:5666/api/?key=…&url=
 * ============================================================================
 */

const axios = require("axios");
const http = require("http");
const https = require("https");

const _http = axios.create({
  timeout: 10 * 1000,
  proxy: false,
  httpsAgent: new https.Agent({ keepAlive: true, rejectUnauthorized: false }),
  httpAgent: new http.Agent({ keepAlive: true }),
  maxRedirects: 5,
});

// ==================== 站点配置 ====================
const KEY = "weilai4k";
const DEFAULT_API = "http://110.42.66.100:12678/api.php";
const DEFAULT_PARSE = "http://110.42.66.100:5666/api/?key=c31bfd818ac47875ab4922f03834afcc&url=";
const UA =
  "Mozilla/5.0 (Linux; Android 12; Pixel 5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/110.0.0.0 Mobile Safari/537.36";
const PAGE_LIMIT = 20;
const CATEGORIES = [
  ["2", "电影"],
  ["1", "电视剧"],
  ["9", "动漫"],
  ["10", "综艺"],
  ["13", "少儿"],
  ["11", "日韩剧"],
  ["12", "美剧"],
];
const VIDEO_RE = /\.(m3u8|mp4|flv|mkv|ts|avi)(\?|#|$)/i;
const URL_KEYS = ["url", "playUrl", "play_url", "video", "m3u8", "src", "link", "data"];

// ==================== 运行时状态 ====================
const runtime = {
  api: DEFAULT_API,
  parseApi: DEFAULT_PARSE,
  cache: new Map(), // url -> [ts, data] 300s 缓存
};

let log = () => {};

// ==================== 工具函数 ====================
function text(value, fallback = "") {
  const result = String(value == null ? "" : value).trim();
  return result || fallback;
}
function pageOf(value) {
  const page = parseInt(value, 10);
  return Number.isFinite(page) && page > 0 ? page : 1;
}
function listOf(value) {
  return Array.isArray(value) ? value : [];
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function stripTags(value) {
  return text(value).replace(/<[^>]+>/g, "").trim();
}

function baseUrl() {
  let base = text(runtime.api, DEFAULT_API).replace(/\/+$/, "");
  if (base.includes("provide/vod")) return `${base}/`;
  if (/\.php$/.test(base)) return `${base}/provide/vod/from/kl/`;
  return `${base}/api.php/provide/vod/from/kl/`;
}

function buildUrl(ac, { tid, pg, wd, ids } = {}) {
  const parts = [`ac=${encodeURIComponent(ac)}`];
  if (tid) parts.push(`t=${encodeURIComponent(tid)}`);
  if (pg) parts.push(`pg=${pg}`);
  if (wd) parts.push(`wd=${encodeURIComponent(wd)}`);
  if (ids) parts.push(`ids=${encodeURIComponent(ids)}`);
  return `${baseUrl()}?${parts.join("&")}`;
}

async function getJson(url, timeout = 8000, maxAttempts = 3) {
  const now = Date.now();
  const hit = runtime.cache.get(url);
  if (hit && now - hit[0] < 300000) return hit[1];
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const response = await _http.get(url, {
        headers: {
          "User-Agent": UA,
          Accept: "application/json, text/plain, */*",
          "Accept-Language": "zh-CN,zh;q=0.9",
        },
        timeout,
        responseType: "json",
        validateStatus: () => true,
      });
      let data = response?.data;
      if (typeof data === "string") {
        const trimmed = data.trim();
        if (trimmed.startsWith("{")) {
          try {
            data = JSON.parse(trimmed);
          } catch {}
        }
      }
      if (data && typeof data === "object" && Array.isArray(data.list)) {
        if (runtime.cache.size >= 200) {
          const oldestKey = runtime.cache.keys().next().value;
          if (oldestKey !== undefined) runtime.cache.delete(oldestKey);
        }
        runtime.cache.set(url, [now, data]);
        return data;
      }
    } catch (e) {
      log("❌", "请求失败", url, e.message);
    }
    if (attempt + 1 < maxAttempts) {
      await sleep(700 + 600 * attempt);
    }
  }
  return {};
}

// ==================== 数据映射 ====================
function parseVod(item) {
  if (!item || typeof item !== "object") return null;
  const id = text(item.vod_id);
  const name = text(item.vod_name);
  if (!id || !name) return null;
  return {
    vod_id: id,
    vod_name: name,
    vod_pic: text(item.vod_pic || item.vod_pic_thumb || item.vod_pic_slide),
    vod_remarks: text(item.vod_remarks),
  };
}

function parseList(arr) {
  return listOf(arr).map(parseVod).filter(Boolean);
}

// ==================== 首页 ====================
async function _home() {
  log("🏠", "首页");
  const classes = CATEGORIES.map(([type_id, type_name]) => ({ type_id, type_name }));
  const filters = {};
  for (const [tid] of CATEGORIES) filters[tid] = [];
  let list = [];
  try {
    const data = await getJson(buildUrl("detail", { pg: 1 }));
    list = parseList(data.list).slice(0, 30);
  } catch (e) {
    log("❌", "首页推荐失败", e.message);
  }
  return { class: classes, filters, list };
}

// ==================== 分类 ====================
async function _category(tid, pg) {
  const page = pageOf(pg);
  log("📂", "分类", tid, `第${page}页`);
  try {
    const data = await getJson(buildUrl("detail", { tid, pg: page }));
    const list = parseList(data.list);
    let pages = parseInt(data.pagecount, 10) || 0;
    if (pages <= 0) pages = list.length ? page + 1 : page;
    let total = parseInt(data.total, 10) || 0;
    if (total <= 0) total = pages * PAGE_LIMIT;
    return { page: page, pagecount: pages, limit: PAGE_LIMIT, total, list };
  } catch (e) {
    log("❌", "分类失败", e.message);
    return { page, pagecount: page, limit: PAGE_LIMIT, total: 0, list: [] };
  }
}

// ==================== 详情 ====================
async function _detail(ids) {
  const rawId = Array.isArray(ids) ? ids[0] : ids;
  const vid = text(rawId).split(",")[0];
  if (!vid) return { list: [] };
  log("📄", "详情", vid);
  try {
    const data = await getJson(buildUrl("detail", { ids: vid }), 12000, 3);
    const info = listOf(data.list)[0];
    if (!info) return { list: [] };
    const vod = parseVod(info) || { vod_id: vid, vod_name: "", vod_pic: "", vod_remarks: "" };
    vod.type_name = text(info.type_name);
    vod.vod_year = text(info.vod_year);
    vod.vod_area = text(info.vod_area);
    vod.vod_lang = text(info.vod_lang);
    vod.vod_actor = text(info.vod_actor);
    vod.vod_director = text(info.vod_director);
    vod.vod_remarks = vod.vod_remarks || text(info.vod_score);
    vod.vod_content = stripTags(info.vod_content || info.vod_blurb);

    const from = [];
    const blocks = [];
    const names = text(info.vod_play_from).split("$$$");
    const groups = text(info.vod_play_url).split("$$$");
    groups.forEach((group, index) => {
      const episodes = [];
      for (const seg of String(group).split("#")) {
        const part = seg.trim();
        if (!part) continue;
        let title = "";
        let url = "";
        const splitIdx = part.indexOf("$");
        if (splitIdx >= 0) {
          title = part.slice(0, splitIdx).trim();
          url = part.slice(splitIdx + 1).trim();
        } else {
          url = part;
        }
        if (!url) continue;
        if (!title) title = `第${episodes.length + 1}集`;
        episodes.push(`${title.replace(/\$/g, " ")}$${url}`);
      }
      if (episodes.length) {
        const name = text(names[index]) || `线路${from.length + 1}`;
        from.push(name.replace(/\$/g, " "));
        blocks.push(episodes.join("#"));
      }
    });
    if (!from.length) return { list: [] };
    vod.vod_play_from = from.join("$$$");
    vod.vod_play_url = blocks.join("$$$");
    return { list: [vod] };
  } catch (e) {
    log("❌", "详情失败", e.message);
    return { list: [] };
  }
}

// ==================== 搜索 ====================
async function _search(wd, pg, quick) {
  const keyword = text(wd);
  const page = pageOf(pg);
  if (!keyword) return { page, pagecount: 1, limit: PAGE_LIMIT, total: 0, list: [] };
  log("🔍", "搜索", keyword, `第${page}页`);
  try {
    const data = await getJson(buildUrl("detail", { wd: keyword, pg: page }));
    const list = parseList(data.list);
    if (quick === "true" || quick === "1") list.length = Math.min(list.length, 10);
    const pages = parseInt(data.pagecount, 10) || 0;
    return { page, pagecount: pages > 0 ? pages : page, limit: PAGE_LIMIT, total: list.length, list };
  } catch (e) {
    log("❌", "搜索失败", e.message);
    return { page, pagecount: 1, limit: PAGE_LIMIT, total: 0, list: [] };
  }
}

// ==================== 播放 ====================
function decodeKl(value) {
  if (!value || value.length <= 3 || !value.toLowerCase().startsWith("kl-")) return "";
  let raw = value.slice(3);
  const cut = raw.indexOf("?");
  if (cut > 0) raw = raw.slice(0, cut);
  raw = raw.replace(/-/g, "+").replace(/_/g, "/");
  while (raw.length % 4) raw += "=";
  try {
    const decoded = Buffer.from(raw, "base64").toString("utf8").trim();
    if (decoded.startsWith("http") || decoded.startsWith("//")) return decoded;
  } catch {}
  return "";
}

function pickUrl(value, depth = 0) {
  if (depth > 4 || value == null) return "";
  if (typeof value === "string") {
    const s = value.trim();
    return s.startsWith("http") || s.startsWith("//") ? s : "";
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = pickUrl(item, depth + 1);
      if (found) return found;
    }
    return "";
  }
  if (typeof value === "object") {
    for (const key of URL_KEYS) {
      if (key in value) {
        const found = pickUrl(value[key], depth + 1);
        if (found) return found;
      }
    }
    for (const v of Object.values(value)) {
      if (v && typeof v === "object") {
        const found = pickUrl(v, depth + 1);
        if (found) return found;
      }
    }
  }
  return "";
}

async function resolveUrl(url) {
  let api = text(runtime.parseApi);
  if (!api) return "";
  if (!api.includes("url=")) {
    if (!api.endsWith("?") && !api.endsWith("&")) api += api.includes("?") ? "&" : "?";
    api += "url=";
  }
  const target = api + encodeURIComponent(url);
  try {
    const response = await _http.get(target, {
      headers: { "User-Agent": UA },
      timeout: 7000,
      responseType: "text",
      validateStatus: () => true,
    });
    const raw = String(response?.data || "").trim();
    if (!raw) return "";
    try {
      return pickUrl(JSON.parse(raw));
    } catch {
      const match = raw.match(/"url"\s*:\s*"([^"]+)"/);
      if (match) return match[1].replace(/\\\//g, "/");
      if (raw.startsWith("http")) return raw.split("\n")[0].trim();
    }
  } catch (e) {
    log("❌", "解析失败", e.message);
  }
  return "";
}

function normalizeUrl(url) {
  const target = text(url);
  if (target.startsWith("//")) return `https:${target}`;
  return target;
}

function direct(url) {
  return { parse: 0, jx: 0, url: normalizeUrl(url), header: { "User-Agent": UA } };
}

async function _play(flag, playUrl) {
  const id = text(playUrl);
  if (!id) return { parse: 1, jx: 0, url: "", header: {} };
  const low = id.toLowerCase();
  if ((low.startsWith("http://") || low.startsWith("https://") || low.startsWith("//")) && VIDEO_RE.test(id))
    return direct(id);
  const kl = decodeKl(id);
  if (kl && VIDEO_RE.test(kl)) return direct(kl);
  let real = await resolveUrl(id);
  if (!real && kl) real = await resolveUrl(kl);
  if (real && VIDEO_RE.test(real)) return direct(real);
  const sniffTarget = normalizeUrl(real || kl || id);
  return { parse: 1, jx: 0, url: sniffTarget, header: { "User-Agent": UA } };
}

// ==================== 路由注册（Fastify T4）====================
const meta = {
  key: KEY,
  name: "[优]未来4K",
  type: 4,
  api: "/video/weilai4k",
  searchable: 1,
  quickSearch: 1,
  filterable: 0,
  changeable: 0,
};

module.exports = async (app, opt) => {
  const fastifyLog = app?.log?.info?.bind(app?.log);
  log = (...args) => {
    const msg = args
      .map((a) => (typeof a === "object" ? JSON.stringify(a) : String(a)))
      .join(" ");
    (fastifyLog || console.log)(`[未来4K] ${msg}`);
  };

  app.get(meta.api, async (req) => {
    const { t, ac, pg, ids, flag, play, wd, quick, extend } = req.query;
    try {
      if (play) return await _play(flag || "", play);
      if (wd) return await _search(wd, pg || "1", quick);
      if (ac === "detail") {
        if (t) return await _category(t, pg || "1");
        if (ids)
          return await _detail(String(ids).split(",").map((s) => s.trim()).filter(Boolean));
      }
      return await _home();
    } catch (e) {
      log("❌", "API错误", e.message);
      return {
        class: CATEGORIES.map(([type_id, type_name]) => ({ type_id, type_name })),
        filters: {},
        list: [],
        page: 1,
        pagecount: 1,
        limit: 0,
        total: 0,
        error: e.message,
      };
    }
  });

  // 扩展配置：api / playUrl
  const ext = opt && opt.ext ? opt.ext : {};
  if (ext.api) runtime.api = text(ext.api, runtime.api);
  if (ext.playUrl || ext.parse) runtime.parseApi = text(ext.playUrl || ext.parse, runtime.parseApi);

  if (opt && Array.isArray(opt.sites)) opt.sites.push(meta);
  log("🚀", meta.name, "加载完成", baseUrl());
};
