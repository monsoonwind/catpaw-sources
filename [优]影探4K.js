/**
 * [优]影探4K - Fastify T4 源
 * ============================================================================
 * 由 Python 站源 影探4K.py 适配为 T4（路由协议对齐 华数.js / 独播库.js 模版）
 *
 * 站型：苹果CMS 的 app 接口（cms.lyyytv.cn /api.php/app/*）
 *  - 分类：/api.php/app/nav（含 type_extend 筛选）
 *  - 列表：/api.php/app/video；详情：/api.php/app/video_detail；搜索：/api.php/app/search
 *  - 播放：fys 解析链（parsesId=6 专线 / 5 通用）
 *      返回 https://baidu.con/<key16><base64> 形态，前 16 字符当 key/iv AES-CBC 解
 *  - lvdou+<b64> 线路：AES-CBC(key=CMS_KEY[0:16], iv=CMS_KEY[16:32]) 解密
 * ============================================================================
 */

const { createDecipheriv } = require("crypto");
const axios = require("axios");
const http = require("http");
const https = require("https");

const _http = axios.create({
  timeout: 25 * 1000,
  httpsAgent: new https.Agent({ keepAlive: true, rejectUnauthorized: false }),
  httpAgent: new http.Agent({ keepAlive: true }),
  maxRedirects: 5,
});

// ==================== 站点配置 ====================
const KEY = "yitan4k";
const DEFAULT_HOST = "http://cms.lyyytv.cn";
const UA = "okhttp/4.12.0";
const CHAIN_API = "http://fys.lyyytv.cn/api/index?parsesId=6&appid=10001&videoUrl=";
const PARSE_API = "http://fys.lyyytv.cn/api/index?parsesId=5&appid=10001&videoUrl=";
const CMS_KEY = "wP5bvxoc3yv7FoBQENFZuAF0EUYr4LTy";
const DEC_PREFIX = "https://baidu.con/";
const PAGE_LIMIT = 20;
const MEDIA_RE = /\.(?:mp4|m3u8|m3u|flv|mkv|ts|mov|webm|m4v|mpd)(?:[?#]|$)/i;
const YT4K_HOST_RE = /(?:^|\.)(?:ym4kjx|hd4kjx|sd4kjx|mm4kjx|mv4kjx|vk4kjx)\.lyyytv\.cn$/i;
const FILTER_KEYS = [
  ["class", "类型"],
  ["area", "地区"],
  ["lang", "语言"],
  ["year", "年份"],
  ["letter", "字母"],
  ["by", "排序"],
  ["sort", "顺序"],
  ["star", "主演"],
  ["director", "导演"],
  ["state", "状态"],
  ["version", "版本"],
];

// ==================== 运行时状态 ====================
const runtime = { host: DEFAULT_HOST };

let log = () => {};

// ==================== 工具函数 ====================
function text(value, fallback = "") {
  const result = String(value == null ? "" : value).trim();
  return result || fallback;
}
function clean(value) {
  return text(value)
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}
function safe(value) {
  return clean(value).replace(/\$/g, " ").replace(/#/g, " ").trim();
}
function pageOf(value) {
  const page = parseInt(value, 10);
  return Number.isFinite(page) && page > 0 ? page : 1;
}
function listOf(value) {
  return Array.isArray(value) ? value : [];
}
function objectOf(value) {
  if (value && typeof value === "object") return value;
  try {
    const parsed = JSON.parse(String(value || ""));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}
function fixUrl(value) {
  let url = text(value);
  if (url.startsWith("//")) url = `http:${url}`;
  return url;
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ==================== AES-CBC 解密 ====================
function aesCbcDecrypt(data, key, iv) {
  const decipher = createDecipheriv(`aes-${key.length * 8}-cbc`, key, iv);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

// https://baidu.con/<16 字符 key><base64(ct)> → AES-CBC(key, key) 明文
function decryptBaidu(url) {
  if (!url.startsWith(DEC_PREFIX)) return "";
  const body = url.slice(DEC_PREFIX.length);
  if (body.length <= 16) return "";
  const key = Buffer.from(body.slice(0, 16), "utf8");
  const raw = Buffer.from(body.slice(16), "base64");
  if (!raw.length || raw.length % 16) return "";
  try {
    const plain = aesCbcDecrypt(raw, key, key).toString("utf8");
    return plain.startsWith("http") ? plain : "";
  } catch {
    return "";
  }
}

// lvdou+<b64> → AES-CBC(key=CMS_KEY[0:16], iv=CMS_KEY[16:32])
function decryptLvdou(value) {
  const body = value.slice(6).trim();
  try {
    const raw = Buffer.from(body, "base64");
    const key = Buffer.from(CMS_KEY.slice(0, 16), "utf8");
    const iv = Buffer.from(CMS_KEY.slice(16, 32), "utf8");
    const plain = aesCbcDecrypt(raw, key, iv).toString("utf8");
    return plain.startsWith("http") ? plain : "";
  } catch {
    return "";
  }
}

// ==================== HTTP ====================
async function apiGet(url, timeout = 20000) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await _http.get(url, {
        headers: { "User-Agent": UA, Accept: "application/json", "Accept-Encoding": "identity" },
        timeout,
        responseType: "text",
        validateStatus: () => true,
      });
      return objectOf(response?.data);
    } catch (e) {
      log("❌", "请求失败", url, e.message);
    }
    await sleep(400);
  }
  return {};
}

async function cms(action, params) {
  const query = Object.entries(params || {})
    .filter(([, v]) => v !== undefined && v !== null && String(v) !== "")
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join("&");
  return apiGet(`${runtime.host}/api.php/app/${action}?${query}`);
}

// ==================== 数据映射 ====================
function parseItem(item) {
  if (!item || typeof item !== "object") return null;
  const id = text(item.vod_id || item.id);
  const name = clean(item.vod_name || item.name);
  if (!id || !name) return null;
  let remarks = clean(item.vod_remarks);
  const score = text(item.vod_score);
  if (!remarks && score && score !== "0.0" && score !== "0") remarks = `评分 ${score}`;
  return { vod_id: id, vod_name: name, vod_pic: fixUrl(item.vod_pic || item.vod_pic_thumb), vod_remarks: remarks };
}

function parseItems(arr) {
  return listOf(arr).map(parseItem).filter(Boolean);
}

// ==================== 首页 ====================
async function _home() {
  log("🏠", "首页");
  const classes = [];
  const filters = {};
  try {
    const data = await cms("nav", { token: "" });
    for (const item of listOf(data.list)) {
      const tid = text(item.type_id);
      const name = clean(item.type_name);
      if (!tid || !name) continue;
      classes.push({ type_id: tid, type_name: name });
      const fl = [];
      const ext = item.type_extend && typeof item.type_extend === "object" ? item.type_extend : {};
      for (const [key, label] of FILTER_KEYS) {
        const raw = clean(ext[key]);
        if (!raw) continue;
        const values = [{ n: "全部", v: "" }];
        const seen = new Set();
        for (const v of raw.split(",")) {
          const value = v.trim();
          if (!value || seen.has(value)) continue;
          seen.add(value);
          values.push({ n: value, v: value });
        }
        if (values.length > 1) fl.push({ key, name: label, value: values });
      }
      filters[tid] = fl;
    }
  } catch (e) {
    log("❌", "分类失败", e.message);
  }
  if (!classes.length) classes.push({ type_id: "1", type_name: "电影" });
  let list = [];
  try {
    const data = await cms("index_video", { token: "" });
    for (const block of listOf(data.list)) {
      if (block && typeof block === "object") list.push(...parseItems(block.vlist));
    }
  } catch (e) {
    log("❌", "首页推荐失败", e.message);
  }
  return { class: classes, filters, list };
}

// ==================== 分类 ====================
async function _category(tid, pg, extend) {
  const page = pageOf(pg);
  const ext = extend && typeof extend === "object" ? extend : {};
  log("📂", "分类", tid, `第${page}页`);
  const params = { tid: String(tid || ""), pg: String(page), limit: String(PAGE_LIMIT) };
  for (const [key] of FILTER_KEYS) {
    const v = text(ext[key]);
    if (v && v !== "all") params[key] = v;
  }
  try {
    const data = await cms("video", params);
    const list = parseItems(data.list);
    let pages = parseInt(data.pagecount, 10) || 0;
    const limit = parseInt(data.limit, 10) || PAGE_LIMIT;
    if (pages <= 0) pages = list.length >= limit ? page + 1 : page;
    const total = parseInt(data.total, 10) || 0;
    return { page, pagecount: pages, limit, total, list };
  } catch (e) {
    log("❌", "分类失败", e.message);
    return { page, pagecount: page, limit: PAGE_LIMIT, total: 0, list: [] };
  }
}

// ==================== 详情 ====================
async function _detail(ids) {
  const rawId = Array.isArray(ids) ? ids[0] : ids;
  const vid = text(rawId);
  if (!vid) return { list: [] };
  log("📄", "详情", vid);
  try {
    const data = await cms("video_detail", { id: vid });
    const d = data.data && typeof data.data === "object" ? data.data : {};
    if (!Object.keys(d).length) return { list: [] };
    const froms = text(d.vod_play_from).split("$$$").filter(Boolean);
    const rawUrls = text(d.vod_play_url).split("$$$");
    const blocks = rawUrls.map((group) => {
      const episodes = [];
      for (const part of String(group).split("#")) {
        const seg = part.trim();
        if (!seg) continue;
        let title = "正片";
        let url = seg;
        if (seg.includes("$")) [title, url] = seg.split("$", 2);
        title = safe(title) || "正片";
        url = url.trim();
        if (url) episodes.push(`${title}$${url}`);
      }
      return episodes.join("#");
    });
    while (froms.length < blocks.length) froms.push(`线路${froms.length + 1}`);
    const pairs = froms
      .map((name, index) => [name, blocks[index] || ""])
      .filter(([, block]) => block);
    // 4K 线路置前
    pairs.sort(
      (a, b) =>
        Number(!a[0].toLowerCase().includes("4k")) -
        Number(!b[0].toLowerCase().includes("4k"))
    );
    const vod = {
      vod_id: vid,
      vod_name: clean(d.vod_name),
      vod_pic: fixUrl(d.vod_pic || d.vod_pic_thumb),
      type_name: clean(d.vod_class),
      vod_year: text(d.vod_year),
      vod_area: clean(d.vod_area),
      vod_lang: clean(d.vod_lang),
      vod_remarks: clean(d.vod_remarks),
      vod_actor: clean(d.vod_actor),
      vod_director: clean(d.vod_director),
      vod_content: clean(d.vod_content || d.vod_blurb),
      vod_play_from: pairs.map((p) => p[0]).join("$$$"),
      vod_play_url: pairs.map((p) => p[1]).join("$$$"),
    };
    if (!pairs.length) {
      vod.vod_play_from = "网页";
      vod.vod_play_url = `正片$${runtime.host}/api.php/app/video_detail?id=${vid}`;
    }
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
    const data = await cms("search", { text: keyword, pg: String(page) });
    const list = parseItems(data.list);
    if (quick === "true" || quick === "1") list.length = Math.min(list.length, 10);
    return { page, pagecount: 1, limit: PAGE_LIMIT, total: list.length, list };
  } catch (e) {
    log("❌", "搜索失败", e.message);
    return { page, pagecount: 1, limit: PAGE_LIMIT, total: 0, list: [] };
  }
}

// ==================== 播放 ====================
async function chainResolve(mediaUrl) {
  const data = await apiGet(CHAIN_API + encodeURIComponent(mediaUrl), 25000);
  return decryptBaidu(text(data.url));
}

async function parseResolve(pageUrl) {
  const data = await apiGet(PARSE_API + encodeURIComponent(pageUrl), 25000);
  const url = text(data.url);
  if (url.startsWith(DEC_PREFIX)) return decryptBaidu(url);
  return url.startsWith("http") ? url : "";
}

function playHeader() {
  return { "User-Agent": UA };
}

async function _play(flag, playUrl) {
  let url = text(playUrl).trim();
  if (!url) return { parse: 1, jx: 0, url: "", header: {} };
  try {
    if (url.startsWith("lvdou+")) url = decryptLvdou(url) || url;
    if (MEDIA_RE.test(url)) {
      let host = "";
      try {
        host = new URL(url).hostname || "";
      } catch {}
      if (YT4K_HOST_RE.test(host) || host.includes("lyyytv.cn")) {
        const real = await chainResolve(url);
        if (real) return { parse: 0, jx: 0, url: real, header: playHeader() };
      }
      return { parse: 0, jx: 0, url, header: playHeader() };
    }
    const real = await parseResolve(url);
    if (real) return { parse: 0, jx: 0, url: real, header: playHeader() };
    if (url.startsWith("http")) return { parse: 1, jx: 0, url, header: {} };
  } catch (e) {
    log("❌", "播放失败", e.message);
  }
  return { parse: 1, jx: 0, url, header: {} };
}

// ==================== 路由注册（Fastify T4）====================
const meta = {
  key: KEY,
  name: "[优]影探4K",
  type: 4,
  api: "/video/yitan4k",
  searchable: 1,
  quickSearch: 1,
  filterable: 1,
  changeable: 0,
};

module.exports = async (app, opt) => {
  const fastifyLog = app?.log?.info?.bind(app?.log);
  log = (...args) => {
    const msg = args
      .map((a) => (typeof a === "object" ? JSON.stringify(a) : String(a)))
      .join(" ");
    (fastifyLog || console.log)(`[影探4K] ${msg}`);
  };

  app.get(meta.api, async (req) => {
    const { t, ac, pg, ids, flag, play, wd, quick, extend } = req.query;
    try {
      if (play) return await _play(flag || "", play);
      if (wd) return await _search(wd, pg || "1", quick);
      if (ac === "detail") {
        if (t) {
          let extendObj = {};
          if (extend) {
            try {
              extendObj = JSON.parse(extend);
            } catch {}
          }
          return await _category(t, pg || "1", extendObj);
        }
        if (ids)
          return await _detail(String(ids).split(",").map((s) => s.trim()).filter(Boolean));
      }
      return await _home();
    } catch (e) {
      log("❌", "API错误", e.message);
      return {
        class: [{ type_id: "1", type_name: "电影" }],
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

  // 扩展配置：host
  const ext = opt && opt.ext ? opt.ext : {};
  if (ext.host) runtime.host = text(ext.host, runtime.host).replace(/\/$/, "");

  if (opt && Array.isArray(opt.sites)) opt.sites.push(meta);
  log("🚀", meta.name, "加载完成", runtime.host);
};
