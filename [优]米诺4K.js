/**
 * [优]米诺 - Fastify T4 源
 * ============================================================================
 * 由 Python 站源 米诺.py（MiNO 秒播4K，csp_MiNO 逆向）适配为 T4
 * （路由协议对齐 华数.js / 独播库.js 模版）
 *
 * 协议（dex 字符串表还原）：
 *  1. 握手：POST /api/v1/security/init（ECDH secp256r1，client_pub 65B 未压缩点）
 *     → data.session_id / data.server_pub / data.expires_in
 *  2. 会话密钥：ECDH → HKDF-SHA256(salt=session_id)
 *       info "bwv/apisec/ecdh-signkey/v1" → 签名密钥
 *       info "bwv/apisec/ecdh-bodykey/v1" → 响应体 AES-256-GCM 密钥
 *  3. 签名（业务接口）：METHOD / PATH / 排序 query / sha256(body) / ts / nonce(32hex) /
 *       device_id / session_id / 1.0.13 → X-Sign = hex(HMAC-SHA256)
 *  4. 响应 data.enc==1 → payload = base64(iv[12] | AES-256-GCM 密文+tag)
 *       code 4600/4601/401 重新握手；4805 换 device_id
 *  5. 播放：详情 vod_url_with_player[].url = "名称$tk:xxx#名称2$tk:yyy"
 *       POST /api/v1/vod/ticket {"token":"tk:xxx"} → data.ticket
 *       base64url(json).sig → data.url + data.parse_api（可能含 {md5} 占位）→ 真实 m3u8
 * ============================================================================
 */

const {
  createECDH,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
} = require("crypto");
const axios = require("axios");
const http = require("http");
const https = require("https");

const _http = axios.create({
  timeout: 20 * 1000,
  httpsAgent: new https.Agent({ keepAlive: true, rejectUnauthorized: false }),
  httpAgent: new http.Agent({ keepAlive: true }),
  maxRedirects: 5,
});

// ==================== 站点配置 ====================
const KEY = "minuo";
const DEFAULT_HOST = "http://43.248.128.122:578";
const UA = "okhttp/4.12.0";
const APP_VERSION = "1.0.13";
const VERSION_CODE = "13";
const DEVICE_RISK = "5";
const APP_VERIFY_SIGN =
  "9D3F7BAD0E160DD63437A1D3267AE87C426700E376D505809E1055BBA42C15E9";
const PAGE_LIMIT = 20;

const CLASSES = [
  ["1", "电影"],
  ["2", "连续剧"],
  ["3", "综艺"],
  ["4", "动漫"],
  ["20", "短剧"],
  ["21", "少儿"],
  ["22", "漫剧"],
  ["23", "纪录片"],
];
const SORTS = [["", "默认"], ["hits", "最热"], ["score", "评分"]];
const AREAS = [["", "全部"], ["内地", "内地"], ["中国香港", "中国香港"], ["中国台湾", "中国台湾"],
  ["美国", "美国"], ["韩国", "韩国"], ["日本", "日本"], ["英国", "英国"],
  ["法国", "法国"], ["泰国", "泰国"], ["印度", "印度"]];
const LANGS = [["", "全部"], ["国语", "国语"], ["英语", "英语"], ["日语", "日语"],
  ["韩语", "韩语"], ["粤语", "粤语"]];
const YEARS = [["", "全部"], ...Array.from({ length: 18 }, (_, i) => {
  const year = String(2026 - i);
  return [year, year];
})];

// ==================== 运行时状态 ====================
const runtime = {
  host: DEFAULT_HOST,
  deviceId: randomBytes(16).toString("hex"),
  sessionId: "",
  signKey: Buffer.alloc(0),
  bodyKey: Buffer.alloc(0),
  expires: 0,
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
function objectOf(value) {
  if (value && typeof value === "object") return value;
  try {
    const parsed = JSON.parse(String(value || ""));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}
function fixPic(value) {
  let url = text(value);
  if (url.startsWith("//")) url = `https:${url}`;
  return url;
}
function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}
function md5Hex(value) {
  return createHash("md5").update(value).digest("hex");
}
function sortQuery(query) {
  if (!query) return "";
  return query
    .split("&")
    .filter(Boolean)
    .sort((a, b) => {
      const ka = a.split("=")[0];
      const kb = b.split("=")[0];
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    })
    .join("&");
}

// ==================== AES-256-GCM ====================
// payload = base64(iv[12] | 密文 + tag[16])，无 AAD
function gcmDecrypt(bodyKey, payload) {
  const blob = Buffer.from(String(payload || ""), "base64");
  if (blob.length <= 28) return null;
  const iv = blob.subarray(0, 12);
  const tag = blob.subarray(blob.length - 16);
  const data = blob.subarray(12, blob.length - 16);
  try {
    const decipher = createDecipheriv("aes-256-gcm", bodyKey, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]);
  } catch (e) {
    log("❌", "GCM解密失败", e.message);
    return null;
  }
}

// ==================== 会话握手 ====================
function hkdf(ikm, salt, info) {
  return Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from(info, "utf8"), 32));
}

function resetSession() {
  runtime.sessionId = "";
  runtime.signKey = Buffer.alloc(0);
  runtime.bodyKey = Buffer.alloc(0);
  runtime.expires = 0;
}

async function ensureSession() {
  if (runtime.sessionId && Date.now() < runtime.expires) return true;
  resetSession();
  const ecdh = createECDH("prime256v1");
  const clientPub = ecdh.generateKeys(); // 65B 未压缩点
  const body = JSON.stringify({
    platform: "android",
    version: APP_VERSION,
    device_id: runtime.deviceId,
    client_pub: clientPub.toString("base64"),
    device_brand: "Xiaomi",
    device_manufacturer: "Xiaomi",
    device_model: "MI 8",
    sig_src: "java",
    so_version: 13,
  });
  try {
    const response = await _http.post(`${runtime.host}/api/v1/security/init`, body, {
      headers: { "User-Agent": UA, "Content-Type": "application/json" },
      responseType: "json",
      validateStatus: () => true,
    });
    const data = objectOf(objectOf(response?.data).data);
    const sessionId = text(data.session_id);
    const serverPub = Buffer.from(text(data.server_pub), "base64");
    if (!sessionId || serverPub.length !== 65 || serverPub[0] !== 4) {
      log("❌", "握手失败", JSON.stringify(response?.data || {}).slice(0, 200));
      return false;
    }
    const secret = ecdh.computeSecret(serverPub);
    runtime.sessionId = sessionId;
    runtime.signKey = hkdf(secret, Buffer.from(sessionId, "utf8"), "bwv/apisec/ecdh-signkey/v1");
    runtime.bodyKey = hkdf(secret, Buffer.from(sessionId, "utf8"), "bwv/apisec/ecdh-bodykey/v1");
    const ttl = parseInt(data.expires_in, 10) || 600;
    runtime.expires = Date.now() + Math.max(60, ttl - 60) * 1000;
    log("🔑", "握手成功", sessionId);
    return true;
  } catch (e) {
    log("❌", "握手异常", e.message);
    return false;
  }
}

// ==================== 签名请求 ====================
async function apiRequest(path, query = "", method = "GET", body = "") {
  let last = {};
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (!(runtime.sessionId && Date.now() < runtime.expires)) {
      if (!(await ensureSession())) return last;
    }
    const ts = String(Math.floor(Date.now() / 1000));
    const nonce = randomBytes(16).toString("hex");
    const raw = Buffer.from(body, "utf8");
    const bodyHash = sha256Hex(raw);
    const q = sortQuery(query);
    const source = [
      method.toUpperCase(),
      path,
      q,
      bodyHash,
      ts,
      nonce,
      runtime.deviceId,
      runtime.sessionId,
      APP_VERSION,
    ].join("\n");
    const sign = createHmac("sha256", runtime.signKey).update(source).digest("hex");
    const headers = {
      "User-Agent": UA,
      "X-Session-Id": runtime.sessionId,
      "X-Device-Id": runtime.deviceId,
      "X-Version-Code": VERSION_CODE,
      "X-Device-Risk": DEVICE_RISK,
      "app-os": "android",
      "app-api-verify-sign": APP_VERIFY_SIGN,
      "X-App-Version": APP_VERSION,
      "X-Timestamp": ts,
      "X-Nonce": nonce,
      "X-Sign": sign,
      "X-Body-Sha256": bodyHash,
    };
    if (raw.length) headers["Content-Type"] = "application/json; charset=utf-8";
    const url = `${runtime.host}${path}${q ? `?${q}` : ""}`;
    try {
      const response =
        method === "GET"
          ? await _http.get(url, { headers, responseType: "text", validateStatus: () => true })
          : await _http.post(url, raw, { headers, responseType: "text", validateStatus: () => true });
      last = objectOf(response?.data);
    } catch (e) {
      log("❌", "请求失败", url, e.message);
      return last;
    }
    const code = last.code;
    if ([4600, 4601, 401].includes(Number(code)) && attempt === 0) {
      resetSession();
      continue;
    }
    if (Number(code) === 4805 && attempt === 0) {
      runtime.deviceId = randomBytes(16).toString("hex");
      resetSession();
      continue;
    }
    const data = last.data;
    if (data && typeof data === "object" && data.enc === 1 && data.payload) {
      const plain = gcmDecrypt(runtime.bodyKey, data.payload);
      if (plain) {
        try {
          last.data = JSON.parse(plain.toString("utf8"));
        } catch {}
      }
    }
    return last;
  }
  return last;
}

// ==================== 数据映射 ====================
function parseVod(item) {
  if (!item || typeof item !== "object") return null;
  const id = text(item.vod_id);
  const name = text(item.vod_name);
  if (!id || !name) return null;
  let remarks = text(item.vod_remarks);
  if (!remarks) {
    const bits = [item.vod_year, item.vod_area].map((v) => text(v)).filter(Boolean);
    remarks = bits.join("·");
  }
  if (!remarks && item.vod_score) remarks = `评分${item.vod_score}`;
  return {
    vod_id: id,
    vod_name: name,
    vod_pic: fixPic(item.vod_pic),
    vod_remarks: remarks,
  };
}

function parseList(videos) {
  return listOf(videos).map(parseVod).filter(Boolean);
}

// ==================== 首页 ====================
function buildFilters() {
  const options = (pairs) => pairs.map(([v, n]) => ({ n, v }));
  const filters = {};
  for (const [tid] of CLASSES) {
    filters[tid] = [
      { key: "sort", name: "排序", value: options(SORTS) },
      { key: "area", name: "地区", value: options(AREAS) },
      { key: "year", name: "年份", value: options(YEARS) },
      { key: "lang", name: "语言", value: options(LANGS) },
    ];
  }
  return filters;
}

async function _home() {
  log("🏠", "首页");
  let list = [];
  try {
    const data = await apiRequest("/api/v1/category/videos", `page=1&page_size=${PAGE_LIMIT}&type_id=2`);
    list = parseList(objectOf(data.data).videos);
  } catch (e) {
    log("❌", "首页推荐失败", e.message);
  }
  return {
    class: CLASSES.map(([type_id, type_name]) => ({ type_id, type_name })),
    filters: buildFilters(),
    list,
  };
}

// ==================== 分类 ====================
async function _category(tid, pg, extend) {
  const page = pageOf(pg);
  const ext = extend && typeof extend === "object" ? extend : {};
  log("📂", "分类", tid, `第${page}页`);
  const parts = [`type_id=${encodeURIComponent(text(tid))}`, `page=${page}`, `page_size=${PAGE_LIMIT}`];
  for (const k of ["sort", "area", "year", "lang", "class"]) {
    const v = text(ext[k]);
    if (v && v !== "全部") parts.push(`${k}=${encodeURIComponent(v)}`);
  }
  try {
    const data = await apiRequest("/api/v1/category/videos", parts.join("&"));
    const info = objectOf(data.data);
    const list = parseList(info.videos);
    const pag = objectOf(info.pagination);
    let pages = parseInt(pag.total_pages, 10) || 0;
    if (pages <= 0) pages = list.length ? page + 1 : page;
    const total = parseInt(pag.total, 10) || 0;
    return { page, pagecount: pages, limit: PAGE_LIMIT, total, list };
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
    const data = await apiRequest("/api/v1/video/detail", `id=${encodeURIComponent(vid)}`);
    const info = objectOf(objectOf(data.data).vod_info);
    if (!Object.keys(info).length) return { list: [] };
    const from = [];
    const blocks = [];
    for (const line of listOf(info.vod_url_with_player)) {
      const code = text(line.code);
      const name = text(line.name) || code;
      const raw = text(line.url);
      if (!raw) continue;
      const episodes = [];
      const seen = new Set();
      for (const seg of raw.split("#")) {
        const part = seg.trim();
        if (!part || !part.includes("$")) continue;
        const split = part.indexOf("$");
        const ep = part.slice(0, split).trim().replace(/\$/g, " ");
        const token = part.slice(split + 1).trim();
        if (!ep || !token || seen.has(token)) continue;
        seen.add(token);
        episodes.push(`${ep}$${code}|${token}`);
      }
      if (episodes.length) {
        from.push(name.replace(/\$/g, " ").replace(/#/g, " "));
        blocks.push(episodes.join("#"));
      }
    }
    if (!from.length) return { list: [] };
    const vod = {
      vod_id: text(info.vod_id) || vid,
      vod_name: text(info.vod_name),
      vod_pic: fixPic(info.vod_pic),
      type_name: text(info.vod_class || info.type_name),
      vod_year: text(info.vod_year).slice(0, 4),
      vod_area: text(info.vod_area),
      vod_actor: text(info.vod_actor),
      vod_director: text(info.vod_director),
      vod_remarks: text(info.vod_remarks) || (info.vod_score ? `评分${info.vod_score}` : ""),
      vod_content: text(info.vod_content || info.vod_blurb),
      vod_play_from: from.join("$$$"),
      vod_play_url: blocks.join("$$$"),
    };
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
    const data = await apiRequest("/api/v1/search", `page=${page}&wd=${encodeURIComponent(keyword)}`);
    const info = objectOf(data.data);
    const list = parseList(info.hits);
    if (quick === "true" || quick === "1") list.length = Math.min(list.length, 10);
    const pages = parseInt(info.total_pages, 10) || 0;
    return { page, pagecount: pages > 0 ? pages : page, limit: PAGE_LIMIT, total: list.length, list };
  } catch (e) {
    log("❌", "搜索失败", e.message);
    return { page, pagecount: 1, limit: PAGE_LIMIT, total: 0, list: [] };
  }
}

// ==================== 播放 ====================
async function fetchTicket(token) {
  try {
    const data = await apiRequest(
      "/api/v1/vod/ticket",
      "",
      "POST",
      JSON.stringify({ token })
    );
    if (String(data.code) !== "1") return "";
    return text(objectOf(data.data).ticket);
  } catch (e) {
    log("❌", "取票失败", e.message);
    return "";
  }
}

function b64UrlJson(value) {
  let raw = String(value || "").replace(/-/g, "+").replace(/_/g, "/");
  while (raw.length % 4) raw += "=";
  try {
    return JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
  } catch {
    return {};
  }
}

async function resolveTicket(ticket) {
  const data = objectOf(b64UrlJson(String(ticket || "").split(".")[0]).data);
  const url = text(data.url);
  let api = text(data.parse_api);
  api = api.replace(/\\u00026/g, "&").replace(/\u0002/g, "").replace(/\\u0002/g, "");
  if (!url) return { real: "", target: "" };
  const candidates = [];
  if (api) {
    if (api.startsWith("/")) api = runtime.host + api;
    if (api.includes("{md5}")) {
      candidates.push(api.replace("{md5}", md5Hex(url)));
      candidates.push(api.replace("{md5}", encodeURIComponent(url)));
    } else {
      candidates.push(api + encodeURIComponent(url));
    }
  }
  for (const target of candidates) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const response = await _http.get(target, {
          headers: { "User-Agent": UA },
          timeout: 25000,
          responseType: "text",
          validateStatus: () => true,
        });
        const raw = String(response?.data || "").trim();
        if (!raw) continue;
        if (raw.startsWith("{")) {
          const obj = objectOf(raw);
          let real = text(obj.url) || text(objectOf(obj.data).url);
          if (real && typeof real === "object") real = text(real.url);
          if (real.startsWith("http")) return { real, target };
        } else if (raw.startsWith("http")) {
          return { real: raw.split("\n")[0].trim(), target };
        }
      } catch (e) {
        log("❌", "解析请求失败", e.message);
      }
    }
  }
  return { real: "", target: candidates[0] || "" };
}

async function _play(flag, playUrl) {
  const id = text(playUrl).trim();
  if (!id) return { parse: 1, jx: 0, url: "", header: {} };
  const token = id.includes("|") ? id.slice(id.indexOf("|") + 1).trim() : id;
  if (!token) return { parse: 1, jx: 0, url: "", header: { "User-Agent": UA } };
  try {
    const ticket = await fetchTicket(token);
    if (ticket) {
      const { real, target } = await resolveTicket(ticket);
      if (real.startsWith("http"))
        return { parse: 0, jx: 0, url: real, header: { "User-Agent": UA } };
      if (target.startsWith("http"))
        return { parse: 1, jx: 0, url: target, header: { "User-Agent": UA } };
    }
  } catch (e) {
    log("❌", "播放失败", e.message);
  }
  return { parse: 1, jx: 0, url: token, header: { "User-Agent": UA } };
}

// ==================== 路由注册（Fastify T4）====================
const meta = {
  key: KEY,
  name: "[优]米诺4K",
  type: 4,
  api: "/video/minuo",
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
    (fastifyLog || console.log)(`[米诺] ${msg}`);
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
        class: CLASSES.map(([type_id, type_name]) => ({ type_id, type_name })),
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

  // 扩展配置：base / device_id
  const ext = opt && opt.ext ? opt.ext : {};
  if (ext.base || ext.host) runtime.host = text(ext.base || ext.host, runtime.host).replace(/\/$/, "");
  if (ext.device_id) runtime.deviceId = text(ext.device_id);

  if (opt && Array.isArray(opt.sites)) opt.sites.push(meta);
  log("🚀", meta.name, "加载完成", runtime.host);
};
