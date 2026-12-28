/**
 * [优]懂片帝 - Fastify T4 源
 * ============================================================================
 * 由 drpy3 源 [4K]片帝.js 适配为 T4（路由协议对齐 华数.js / 独播库.js 模版）
 *
 * 站点：dongpian17.com（懂片帝，JSON API）
 * 特性：
 *  - HMAC-SHA256 签名请求（x-ai-movie-* 头）
 *  - 匿名登录（/v1/users/anonymous），支持扩展账号/密码登录
 *  - 首页分类 + 榜单筛选（日榜/周榜/月榜/总榜）
 *  - 详情多线路：官方线路优先、4K 线路置顶
 *  - 播放：token 线路解析 / resolve-line 兜底
 * ============================================================================
 */

const { createHmac, randomBytes, randomUUID } = require("crypto");
const axios = require("axios");
const http = require("http");
const https = require("https");

const _http = axios.create({
  timeout: 15 * 1000,
  httpsAgent: new https.Agent({ keepAlive: true, rejectUnauthorized: false }),
  httpAgent: new http.Agent({ keepAlive: true }),
  maxRedirects: 5,
});

// ==================== 站点配置 ====================
const KEY = "dongpiandi";
const DEFAULT_HOST = "https://dongpian15.com";
const DEFAULT_NAME = "懂片帝";
const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36";
const SIGN_KEY =
  "8b9a908a05eac640e1ee06f52acaa741bfe4ba9e004eeffdbeb635e532e06666";
const KINDS = [
  ["all", "全部"],
  ["movie", "电影"],
  ["series", "剧集"],
  ["short_drama", "短剧"],
  ["anime", "动漫"],
  ["variety", "综艺"],
];
const WINDOWS = [
  ["day", "日榜"],
  ["week", "周榜"],
  ["month", "月榜"],
  ["total", "总榜"],
];
const PAGE_LIMIT = 20;

// ==================== 运行时状态 ====================
const runtime = {
  host: DEFAULT_HOST.replace(/\/$/, ""),
  name: DEFAULT_NAME,
  ua: DEFAULT_UA,
  account: "",
  password: "",
  cookies: new Map(),
  loggedIn: false,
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
function parseExtend(value) {
  if (value && typeof value === "object") return value;
  return objectOf(value);
}

function applyCookie(value) {
  for (const part of String(value || "").split(";")) {
    const split = part.indexOf("=");
    if (split > 0)
      runtime.cookies.set(part.slice(0, split).trim(), part.slice(split + 1).trim());
  }
  runtime.loggedIn = runtime.cookies.size > 0;
}

function cookieHeader() {
  return [...runtime.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

function captureCookies(response) {
  let setCookie = response?.headers?.["set-cookie"] || response?.headers?.["Set-Cookie"];
  if (!setCookie) return;
  if (!Array.isArray(setCookie)) setCookie = [setCookie];
  for (const value of setCookie) {
    const pair = String(value).split(";", 1)[0];
    const split = pair.indexOf("=");
    if (split > 0)
      runtime.cookies.set(pair.slice(0, split).trim(), pair.slice(split + 1).trim());
  }
}

// ==================== 签名请求 ====================
function buildHeaders(method, path, search = "") {
  const timestamp = String(Date.now());
  const nonce = randomBytes(16).toString("hex");
  const message = `${method}\n${path}${search}\n${timestamp}\n${nonce}`;
  const signature = createHmac("sha256", Buffer.from(SIGN_KEY, "utf8"))
    .update(message)
    .digest("hex");
  const headers = {
    "User-Agent": runtime.ua,
    Accept: "application/json",
    "x-ai-movie-client-name": "movie-search-frontend",
    "x-ai-movie-client-version": "1.0.0",
    "x-ai-movie-build-version":
      "dongpiandi-v2026.10.04.1-episode-resume-efd9a7f2e87e-web",
    "x-ai-movie-protocol-version": "2026-07-05.library-v2.playback-v1",
    "x-ai-movie-timestamp": timestamp,
    "x-ai-movie-nonce": nonce,
    "x-ai-movie-signature": signature,
  };
  const cookie = cookieHeader();
  if (cookie) headers.Cookie = cookie;
  return headers;
}

async function apiRequest(method, path, search = "", data) {
  const url = `${runtime.host}${path}${search}`;
  try {
    const options = {
      headers: buildHeaders(method, path, search),
      timeout: 15000,
      responseType: "json",
      validateStatus: () => true,
    };
    const response =
      method === "GET"
        ? await _http.get(url, options)
        : await _http.post(url, data, {
            ...options,
            headers: { ...options.headers, "Content-Type": "application/json" },
          });
    captureCookies(response);
    return objectOf(response?.data);
  } catch (e) {
    log("❌", "请求失败", url, e.message);
    return {};
  }
}

const apiGet = (path, search = "") => apiRequest("GET", path, search);
const apiPost = (path, search, data) => apiRequest("POST", path, search, data);

// ==================== 登录 ====================
async function login() {
  if (!runtime.account || !runtime.password) return false;
  const data = await apiPost("/v1/users/password/login", "", {
    account: runtime.account,
    password: runtime.password,
  });
  if (!data.error && runtime.cookies.size) {
    runtime.loggedIn = true;
    return true;
  }
  return false;
}

async function anonymousLogin() {
  try {
    const response = await _http.post(
      `${runtime.host}/v1/users/anonymous`,
      { anonymous_id: `web_${randomUUID()}` },
      {
        headers: {
          ...buildHeaders("POST", "/v1/users/anonymous"),
          "Content-Type": "application/json",
        },
        timeout: 15000,
        responseType: "json",
        validateStatus: () => true,
      }
    );
    captureCookies(response);
    runtime.loggedIn =
      Number(response?.status) === 200 || Number(response?.status) === 201;
    return runtime.loggedIn;
  } catch {
    return false;
  }
}

async function ensureLogin() {
  if (runtime.loggedIn) return true;
  return runtime.account && runtime.password ? login() : anonymousLogin();
}

// ==================== 数据解析 ====================
function isOfficialLine(line) {
  const label = text(line?.label);
  const provider = text(line?.provider_id).toLowerCase();
  return (
    label.includes("官方") ||
    provider.startsWith("official") ||
    provider.startsWith("bytevod")
  );
}

function shortLineName(label) {
  if (!label.includes("官方")) return label;
  const base = label.split("·")[0].trim();
  for (const segment of base.split("-").reverse()) {
    if (segment.includes("官方")) {
      let name = segment.trim();
      if (base.toUpperCase().includes("4K") && !name.toUpperCase().startsWith("4K"))
        name = `4K${name}`;
      return name;
    }
  }
  return label;
}

function parseCard(card = {}) {
  return {
    vod_id: text(card.id),
    vod_name: text(card.title || card.normalized_title),
    vod_pic: text(card.poster_url || card.backdrop_url),
    vod_remarks: text(card.remarks),
    vod_year: text(card.year),
    vod_area: text(card.area),
    vod_director: listOf(card.directors).join("、"),
    vod_actor: listOf(card.actors).join("、"),
    vod_content: text(card.content || card.description || card.blurb),
  };
}

// ==================== 首页 ====================
async function _home() {
  log("🏠", "首页");
  const classes = KINDS.map(([type_id, type_name]) => ({ type_id, type_name }));
  const filters = {};
  for (const [tid] of KINDS) {
    filters[tid] = [
      {
        key: "window",
        name: "榜单",
        value: WINDOWS.map(([v, n]) => ({ n, v })),
      },
    ];
  }
  // 首页推荐
  let list = [];
  try {
    const data = await apiGet(
      "/v1/feed/home",
      "?scope=public&mode=preview&sections=3&cards=12"
    );
    const sections = listOf(data.sections);
    let target = sections.find(
      (s) => s.id === "feed_sec_everyone_watching" || s.type === "trend"
    );
    if (!target) target = sections.find((s) => listOf(s.cards).length);
    list = listOf(target?.cards).map(parseCard);
  } catch (e) {
    log("❌", "首页推荐失败", e.message);
  }
  return { class: classes, filters, list };
}

// ==================== 分类 ====================
async function _category(tid, pg, extend) {
  const page = pageOf(pg);
  const kind = text(tid || "all");
  const ext = extend && typeof extend === "object" ? extend : {};
  const params = new URLSearchParams({
    sort: "trending",
    window: text(ext.window, "day"),
    page: String(page),
    limit: String(PAGE_LIMIT),
  });
  if (kind && kind !== "all") params.set("kind", kind);
  try {
    const data = await apiGet("/v1/browse/catalog", `?${params.toString()}`);
    const list = listOf(data.cards).map(parseCard);
    const hasMore = Boolean(data.pagination?.has_more);
    const pagecount = hasMore ? page + 1 : page;
    return { page, pagecount, limit: PAGE_LIMIT, total: pagecount * PAGE_LIMIT, list };
  } catch (e) {
    log("❌", "分类失败", e.message);
    return { page, pagecount: 1, limit: PAGE_LIMIT, total: 0, list: [] };
  }
}

// ==================== 详情 ====================
async function fetchAllEpisodes(id, inline) {
  const episodes = [...inline];
  let offset = episodes.length;
  try {
    for (;;) {
      const data = await apiGet(
        `/v1/catalog/${encodeURIComponent(id)}/episodes`,
        `?limit=48&offset=${offset}`
      );
      const batch = listOf(data.episodes);
      if (!batch.length) break;
      episodes.push(...batch);
      if (!data.episode_pagination?.has_more) break;
      offset += batch.length;
    }
  } catch {}
  return episodes;
}

async function _detail(ids) {
  const rawId = Array.isArray(ids) ? ids[0] : ids;
  const id = text(rawId);
  if (!id) return { list: [] };
  log("📄", "详情", id);
  try {
    const data = await apiGet(`/v1/catalog/${encodeURIComponent(id)}`);
    const card = data.card || data;
    let episodes = listOf(card.episodes);
    const episodeCount = Number(card.episode_count) || episodes.length;
    if (episodeCount > episodes.length) episodes = await fetchAllEpisodes(id, episodes);
    const playUrls = episodes
      .map((episode) => {
        const title = text(
          episode.title || episode.display_name || `第${episode.number || ""}集`
        );
        return episode.token ? `${title}$${episode.token}` : "";
      })
      .filter(Boolean);
    const vod = parseCard(card);
    vod.vod_id = id;

    let lines = [];
    const firstToken = episodes[0]?.token;
    if (firstToken) {
      const resolved = await apiGet(
        `/v1/playback/resolve/${encodeURIComponent(firstToken)}`,
        "?view=compact"
      );
      lines = listOf(resolved.line_options).filter(isOfficialLine);
    }
    lines.sort(
      (a, b) =>
        Number(!text(a.label).toUpperCase().includes("4K")) -
        Number(!text(b.label).toUpperCase().includes("4K"))
    );
    if (lines.length && playUrls.length) {
      const used = new Map();
      const from = [];
      const blocks = [];
      for (const line of lines) {
        const lineId = text(line.id);
        if (!lineId) continue;
        let label = shortLineName(
          text(line.label || line.play_from || line.provider_id, "线路")
        );
        const count = (used.get(label) || 0) + 1;
        used.set(label, count);
        if (count > 1) label = `${label}${count}`;
        from.push(label);
        blocks.push(
          playUrls
            .map((entry) => {
              const split = entry.indexOf("$");
              return `${entry.slice(0, split)}$${entry.slice(split + 1)}@@${lineId}`;
            })
            .join("#")
        );
      }
      vod.vod_play_from = from.length ? from.join("$$$") : runtime.name;
      vod.vod_play_url = from.length ? blocks.join("$$$") : playUrls.join("#");
    } else {
      vod.vod_play_from = runtime.name;
      vod.vod_play_url = playUrls.join("#");
    }
    return { list: [vod] };
  } catch (e) {
    log("❌", "详情失败", e.message);
    return { list: [] };
  }
}

// ==================== 播放 ====================
async function resolveLine(ticket, retried = false) {
  let data = await apiPost("/v1/playback/resolve-line", "?view=compact", { ticket });
  if (data.code === "playback_user_session_required" && !retried) {
    await ensureLogin();
    data = await apiPost("/v1/playback/resolve-line", "?view=compact", { ticket });
  }
  return data.line || {};
}

async function _play(flag, playUrl) {
  const id = text(playUrl);
  if (!id) return { parse: 1, jx: 0, url: "", header: {} };
  const split = id.indexOf("@@");
  const token = split >= 0 ? id.slice(0, split) : id;
  const lineId = split >= 0 ? id.slice(split + 2) : "";
  try {
    const data = await apiGet(
      `/v1/playback/resolve/${encodeURIComponent(token)}`,
      "?view=compact"
    );
    const lines = listOf(data.line_options);
    let playUrl = "";
    let target = lineId
      ? lines.find((line) => String(line.id) === lineId)
      : null;
    if (!target && flag && flag !== runtime.name) {
      target = lines.find(
        (line) =>
          text(line.label) === flag ||
          text(line.play_from) === flag ||
          shortLineName(text(line.label)) === flag
      );
    }
    if (target) {
      if (target.url_kind === "m3u8" && !target.resolve_required && target.url) {
        playUrl = target.url;
      } else {
        const ticket = text(target.url).replace("resolve://", "");
        if (ticket) {
          const resolved = await resolveLine(ticket);
          if (resolved.url) playUrl = resolved.url;
        }
      }
    }
    const official = lines.filter(isOfficialLine);
    const fallback = [...official, ...lines.filter((line) => !isOfficialLine(line))];
    if (!playUrl) {
      const candidates = fallback.filter((line) => line.selected);
      for (const line of candidates.length ? candidates : fallback) {
        const ticket = text(line.url).replace("resolve://", "");
        if (!ticket) continue;
        const resolved = await resolveLine(ticket);
        if (resolved.url) {
          playUrl = resolved.url;
          break;
        }
      }
    }
    if (!playUrl) {
      const direct = fallback.find(
        (line) => line.url_kind === "m3u8" && !line.resolve_required && line.url
      );
      if (direct) playUrl = direct.url;
    }
    if (playUrl)
      return { parse: 0, jx: 0, url: playUrl, header: { "User-Agent": runtime.ua } };
    return { parse: 1, jx: 0, url: "", header: { "User-Agent": runtime.ua } };
  } catch (e) {
    log("❌", "播放失败", e.message);
    return { parse: 1, jx: 0, url: "", header: {} };
  }
}

// ==================== 搜索 ====================
async function _search(wd, pg, quick) {
  const keyword = text(wd);
  const page = pageOf(pg);
  if (!keyword)
    return { page, pagecount: 1, limit: PAGE_LIMIT, total: 0, list: [] };
  try {
    const params = new URLSearchParams({
      q: keyword,
      page: String(page),
      limit: String(PAGE_LIMIT),
    });
    const data = await apiGet("/v1/browse/catalog", `?${params.toString()}`);
    const list = listOf(data.cards).map(parseCard);
    if (quick === "true" || quick === "1") list.length = Math.min(list.length, 10);
    return { page, pagecount: 1, limit: PAGE_LIMIT, total: list.length, list };
  } catch (e) {
    log("❌", "搜索失败", e.message);
    return { page, pagecount: 1, limit: PAGE_LIMIT, total: 0, list: [] };
  }
}

// ==================== 路由注册（Fastify T4）====================
const meta = {
  key: KEY,
  name: "[优]懂片帝4K",
  type: 4,
  api: "/video/dongpiandi",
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
    (fastifyLog || console.log)(`[懂片帝] ${msg}`);
  };

  app.get(meta.api, async (req) => {
    const { t, ac, pg, ids, flag, play, wd, quick, extend } = req.query;
    try {
      if (play) return await _play(flag || "", play);
      if (wd)
        return await _search(wd, pg || "1", quick);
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
          return await _detail(
            String(ids).split(",").map((s) => s.trim()).filter(Boolean)
          );
      }
      return await _home();
    } catch (e) {
      log("❌", "API错误", e.message);
      return {
        class: KINDS.map(([type_id, type_name]) => ({ type_id, type_name })),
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

  // 扩展配置：host / account / password / cookie
  const ext = opt && opt.ext ? opt.ext : {};
  if (ext.host) runtime.host = text(ext.host, runtime.host).replace(/\/$/, "");
  if (ext.account) runtime.account = text(ext.account);
  if (ext.password) runtime.password = text(ext.password);
  if (ext.cookie) applyCookie(ext.cookie);
  ensureLogin().catch(() => {});

  if (opt && Array.isArray(opt.sites)) opt.sites.push(meta);
  log("🚀", meta.name, "加载完成", runtime.host);
};
