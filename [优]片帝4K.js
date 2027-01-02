/**
 * [优]片帝4K - Fastify T4 源
 * ============================================================================
 * 由 drpy3 源 [4K]片帝.js 适配为 T4（路由协议对齐 华数.js / 独播库.js 模版）
 *
 * 站点：懂片帝多域名 CloudFront 接入（默认排除已失效的 dongpian17.com）
 * 特性：
 *  - 内置多域名候选池 + 粘性主域名 + 失败熔断冷却 + 自动轮询故障转移
 *  - HMAC-SHA256 签名请求（x-ai-movie-* 头 + x-ai-movie-site-host），遇签名失效自动从前端 JS 动态抓取最新密钥
 *  - 按域名隔离的匿名登录（/v1/users/anonymous），支持扩展账号/密码登录
 *  - 首页分类 + 追剧表（/v1/watch-calendar）+ 排序/榜单/地区/年份全量筛选
 *  - 详情多线路：官方线路优先、4K 线路置顶
 *  - 播放：token 线路解析 / resolve-line 兜底
 *  - 扩展参数（opt.ext）：
 *      host        单域名覆盖（默认置顶并保留内置池兜底）
 *      hosts       域名数组或逗号/空白分隔字符串
 *      strictHost  为 true 时仅使用 ext.host / ext.hosts，不回退内置池
 *      account / password / cookie  可选登录配置
 * ============================================================================
 */

const { createHmac, randomBytes, randomUUID } = require("crypto");
const axios = require("axios");
const http = require("http");
const https = require("https");

const _http = axios.create({
  timeout: 7000,
  httpsAgent: new https.Agent({ keepAlive: true, rejectUnauthorized: false }),
  httpAgent: new http.Agent({ keepAlive: true }),
  maxRedirects: 5,
});

// ==================== 站点配置 ====================
const KEY = "pd4k";

function uniqueHosts(list) {
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const host = normalizeHost(item);
    if (host && !seen.has(host)) {
      seen.add(host);
      out.push(host);
    }
  }
  return out;
}

function normalizeHost(value) {
  const raw = String(value == null ? "" : value).trim().replace(/\/+$/, "");
  if (!raw || !/^https?:\/\//i.test(raw)) return "";
  try {
    const parsed = new URL(raw);
    if (!parsed.host) return "";
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return "";
  }
}

function parseHosts(value) {
  if (Array.isArray(value)) return uniqueHosts(value);
  if (typeof value === "string") {
    return uniqueHosts(value.split(/[\s,;]+/));
  }
  return [];
}

// 覆盖不同 TLS SAN 证书组；排除 DNS 已被污染的 dongpian17.com
const PRIMARY_HOSTS = [
  "https://dongpian18.com",
  "https://dongpian15.com",
  "https://dongpian.ai",
  "https://dongpian16.com",
  "https://dongpian19.com",
  "https://dongpian20.com",
  "https://dongpian21.com",
  "https://dongpian25.com",
  "https://dongpian30.com",
  "https://dongpiandi.ai",
];
const EXTENDED_HOSTS = Array.from({ length: 30 }, (_, i) => i + 1)
  .filter((n) => n !== 17)
  .map((n) => `https://dongpian${n}.com`);
const DEFAULT_HOSTS = uniqueHosts([...PRIMARY_HOSTS, ...EXTENDED_HOSTS]);
const DEFAULT_HOST = DEFAULT_HOSTS[0];

const DEFAULT_NAME = "片帝4K";
const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36";
const DEFAULT_SIGN_KEY =
  "8b9a908a05eac640e1ee06f52acaa741bfe4ba9e004eeffdbeb635e532e06666";
const BUILD_VERSION =
  "dongpiandi-v2026.12.30.1-fca53a41b-fca53a41b6be-web";
const PROTOCOL_VERSION = "2026-07-05.library-v2.playback-v1";

const REQUEST_TIMEOUT_MS = 7000;
const TOTAL_BUDGET_MS = 18000;
const MAX_RETRY_HOSTS = 3;
const FAILURE_THRESHOLD = 2;
const COOLDOWN_BASE_MS = 60 * 1000;
const COOLDOWN_MAX_MS = 5 * 60 * 1000;
const SIGN_KEY_REFRESH_COOLDOWN_MS = 15 * 1000;

const KINDS = [
  ["all", "全部"],
  ["calendar", "追剧表"],
  ["movie", "电影"],
  ["series", "剧集"],
  ["short_drama", "短剧"],
  ["anime", "动漫"],
  ["variety", "综艺"],
  ["documentary", "纪录片"],
  ["sports", "体育"],
];
const SORTS = [
  ["trending", "热播榜"],
  ["heat_desc", "最热"],
  ["updated_desc", "最新更新"],
  ["year_desc", "按年份"],
];
const WINDOWS = [
  ["day", "日榜"],
  ["week", "周榜"],
  ["month", "月榜"],
  ["total", "总榜"],
];
const CALENDAR_DAYS = [
  ["", "今天"],
  ["1", "周一"],
  ["2", "周二"],
  ["3", "周三"],
  ["4", "周四"],
  ["5", "周五"],
  ["6", "周六"],
  ["7", "周日"],
];
const CALENDAR_KINDS = [
  ["all", "全部"],
  ["series", "剧集"],
  ["anime", "动漫"],
  ["movie", "电影"],
  ["variety", "综艺"],
];
const CALENDAR_GROUP_ORDER = ["series", "anime", "movie", "variety"];
const AREAS = ["中国大陆", "香港", "台湾", "美国", "韩国", "日本", "英国", "泰国", "印度"];
const PAGE_LIMIT = 20;

const HAS_ENV_PROXY = Boolean(
  process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy
);

// ==================== 运行时状态 ====================
const runtime = {
  hosts: [...DEFAULT_HOSTS],
  activeHost: DEFAULT_HOST,
  name: DEFAULT_NAME,
  ua: DEFAULT_UA,
  signKey: DEFAULT_SIGN_KEY,
  signKeyRefreshedAt: 0,
  signKeyPromise: null,
  account: "",
  password: "",
  preferDirect: true,
  hostStates: new Map(),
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
function hostNameOf(host) {
  try {
    return new URL(host).host;
  } catch {
    return String(host || "").replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
  }
}
function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function parseJsonObject(raw) {
  if (isPlainObject(raw)) return raw;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed[0] !== "{") return null;
  try {
    const parsed = JSON.parse(trimmed);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
function decodeExtendQuery(query = {}) {
  if (query.extend) {
    const direct = parseJsonObject(query.extend);
    if (direct) return direct;
  }
  if (query.ext) {
    const plain = parseJsonObject(query.ext);
    if (plain) return plain;
    try {
      const decoded = Buffer.from(String(query.ext), "base64").toString("utf8");
      const parsed = parseJsonObject(decoded);
      if (parsed) return parsed;
    } catch {}
  }
  return {};
}
function looksLikeHtml(contentType, rawBody) {
  const ct = String(contentType || "").toLowerCase();
  if (ct.includes("text/html") || ct.includes("application/xhtml")) return true;
  if (typeof rawBody === "string") {
    const head = rawBody.trimStart().slice(0, 64).toLowerCase();
    if (head.startsWith("<!doctype html") || head.startsWith("<html") || head.startsWith("<head")) {
      return true;
    }
  }
  return false;
}
function isCloudFrontGeoBlock(rawBody) {
  const s = typeof rawBody === "string" ? rawBody : "";
  return /cloudfront/i.test(s) && /block access from your country|generated by cloudfront/i.test(s);
}
function formatResponseText(raw) {
  if (typeof raw === "string") return raw;
  if (raw == null) return "";
  try {
    return JSON.stringify(raw);
  } catch {
    return String(raw);
  }
}

// ==================== 域名状态与熔断 ====================
function getHostState(host) {
  let state = runtime.hostStates.get(host);
  if (!state) {
    state = {
      cookies: new Map(),
      loggedIn: false,
      consecutiveFailures: 0,
      cooldownUntil: 0,
      lastError: "",
      useEnvProxy: !runtime.preferDirect && HAS_ENV_PROXY,
    };
    runtime.hostStates.set(host, state);
  }
  return state;
}

function recordHostSuccess(host) {
  const state = getHostState(host);
  state.consecutiveFailures = 0;
  state.cooldownUntil = 0;
  state.lastError = "";
  runtime.activeHost = host;
}

function recordHostFailure(host, reason) {
  const state = getHostState(host);
  state.consecutiveFailures += 1;
  state.lastError = reason;
  if (state.consecutiveFailures >= FAILURE_THRESHOLD) {
    const exponent = Math.min(state.consecutiveFailures - FAILURE_THRESHOLD, 4);
    const cooldownMs = Math.min(COOLDOWN_BASE_MS * 2 ** exponent, COOLDOWN_MAX_MS);
    state.cooldownUntil = Date.now() + cooldownMs;
    log(
      "⚠️",
      "域名进入冷却",
      hostNameOf(host),
      `${Math.round(cooldownMs / 1000)}s`,
      `连续失败=${state.consecutiveFailures}`,
      reason
    );
  }
}

function pickCandidateHosts(preferredHost, maxCount = MAX_RETRY_HOSTS) {
  const pool = runtime.hosts.length ? runtime.hosts : DEFAULT_HOSTS;
  const startHost =
    preferredHost && pool.includes(preferredHost)
      ? preferredHost
      : runtime.activeHost && pool.includes(runtime.activeHost)
        ? runtime.activeHost
        : pool[0];
  const startIdx = Math.max(0, pool.indexOf(startHost));
  const rotated = [...pool.slice(startIdx), ...pool.slice(0, startIdx)];
  const now = Date.now();
  const healthy = [];
  const cooling = [];
  for (const host of rotated) {
    const state = getHostState(host);
    if (state.cooldownUntil <= now) healthy.push(host);
    else cooling.push({ host, until: state.cooldownUntil });
  }
  cooling.sort((a, b) => a.until - b.until);
  const ordered = [...healthy, ...cooling.map((item) => item.host)];
  return ordered.slice(0, Math.min(maxCount, ordered.length));
}

// ==================== Cookie 隔离 ====================
function applyCookie(value, host) {
  if (!host) return;
  const state = getHostState(host);
  for (const part of String(value || "").split(";")) {
    const split = part.indexOf("=");
    if (split > 0) {
      state.cookies.set(part.slice(0, split).trim(), part.slice(split + 1).trim());
    }
  }
  state.loggedIn = state.cookies.size > 0;
}

function cookieHeader(host) {
  const state = getHostState(host);
  return [...state.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

function captureCookies(response, host) {
  let setCookie = response?.headers?.["set-cookie"] || response?.headers?.["Set-Cookie"];
  if (!setCookie) return;
  if (!Array.isArray(setCookie)) setCookie = [setCookie];
  const state = getHostState(host);
  for (const value of setCookie) {
    const pair = String(value).split(";", 1)[0];
    const split = pair.indexOf("=");
    if (split > 0) {
      state.cookies.set(pair.slice(0, split).trim(), pair.slice(split + 1).trim());
    }
  }
}

// ==================== 签名请求与故障转移 ====================
function isSignatureError(status, data) {
  if (status !== 401 || !isPlainObject(data)) return false;
  const code = text(data.code || data.error?.code).toLowerCase();
  const msg = text(data.message || data.error?.message).toLowerCase();
  return code === "invalid_request_signature" || msg.includes("signature");
}

async function fetchTextAsset(url, useEnvProxy, timeout = REQUEST_TIMEOUT_MS) {
  const response = await _http.get(url, {
    headers: { "User-Agent": runtime.ua, Accept: "*/*" },
    timeout,
    proxy: useEnvProxy ? undefined : false,
    responseType: "text",
    transformResponse: [(d) => d],
    validateStatus: () => true,
  });
  if (response?.status >= 200 && response?.status < 300) {
    return typeof response.data === "string" ? response.data : "";
  }
  return "";
}

async function refreshSignKey(host, useEnvProxy) {
  if (runtime.signKeyPromise) return await runtime.signKeyPromise;
  if (Date.now() - runtime.signKeyRefreshedAt < SIGN_KEY_REFRESH_COOLDOWN_MS) {
    return runtime.signKey;
  }
  const targetHost = host || runtime.activeHost || DEFAULT_HOST;
  runtime.signKeyPromise = (async () => {
    try {
      const html = await fetchTextAsset(`${targetHost}/`, useEnvProxy);
      if (!html) return "";
      const assets = [
        ...new Set([...html.matchAll(/\/assets\/([\w.-]+\.js)/g)].map((m) => `/assets/${m[1]}`)),
      ].sort(
        (a, b) =>
          Number(b.includes("transport") || b.includes("index")) -
          Number(a.includes("transport") || a.includes("index"))
      );
      for (const assetPath of assets.slice(0, 12)) {
        const js = await fetchTextAsset(`${targetHost}${assetPath}`, useEnvProxy);
        if (!js || !js.includes("x-ai-movie-signature")) continue;
        const candidates = [
          ...new Set([...js.matchAll(/["'`]([0-9a-f]{64})["'`]/gi)].map((m) => m[1])),
        ];
        if (candidates.length >= 1) {
          runtime.signKey = candidates[0];
          runtime.signKeyRefreshedAt = Date.now();
          log("🔑", "动态刷新签名密钥成功", hostNameOf(targetHost), assetPath);
          return runtime.signKey;
        }
      }
      log("⚠️", "未在前端脚本中找到签名密钥", hostNameOf(targetHost));
      return "";
    } catch (e) {
      log("⚠️", "动态刷新签名密钥失败", hostNameOf(targetHost), e.message);
      return "";
    } finally {
      runtime.signKeyPromise = null;
    }
  })();
  return await runtime.signKeyPromise;
}

function buildHeaders(method, path, search = "", host = DEFAULT_HOST) {
  const timestamp = String(Date.now());
  const nonce = randomBytes(16).toString("hex");
  const message = `${method}\n${path}${search}\n${timestamp}\n${nonce}`;
  const signature = createHmac("sha256", Buffer.from(runtime.signKey || DEFAULT_SIGN_KEY, "utf8"))
    .update(message)
    .digest("hex");
  const headers = {
    "User-Agent": runtime.ua,
    Accept: "application/json",
    "x-ai-movie-client-name": "movie-search-frontend",
    "x-ai-movie-client-version": "1.0.0",
    "x-ai-movie-build-version": BUILD_VERSION,
    "x-ai-movie-protocol-version": PROTOCOL_VERSION,
    "x-ai-movie-site-host": hostNameOf(host),
    "x-ai-movie-timestamp": timestamp,
    "x-ai-movie-nonce": nonce,
    "x-ai-movie-signature": signature,
  };
  const cookie = cookieHeader(host);
  if (cookie) headers.Cookie = cookie;
  return headers;
}

function classifyHttpResponse(response) {
  const status = Number(response?.status || 0);
  const contentType =
    response?.headers?.["content-type"] || response?.headers?.["Content-Type"] || "";
  const rawBody = formatResponseText(response?.data);
  const isHtml = looksLikeHtml(contentType, rawBody);
  const parsed = isHtml ? null : parseJsonObject(rawBody);

  if (status === 403) {
    const detail = isCloudFrontGeoBlock(rawBody)
      ? "HTTP 403 (可能是代理出口被 CloudFront 地区限制)"
      : "HTTP 403";
    return { retryHost: true, error: detail };
  }
  if (status >= 500 || status === 0) {
    return { retryHost: true, error: `HTTP ${status || "UNKNOWN"}` };
  }
  if (status === 401) {
    if (parsed) return { retryHost: false, data: parsed, status, ok: false };
    return {
      retryHost: true,
      error: isHtml ? "HTTP 401 返回 HTML/非 JSON" : "HTTP 401 非有效 JSON",
    };
  }
  if (status >= 200 && status < 300) {
    if (parsed) return { retryHost: false, data: parsed, status, ok: true };
    return {
      retryHost: true,
      error: isHtml ? "返回 HTML/非 JSON" : "响应体非有效 JSON 对象",
    };
  }
  // 其他 4xx：若是有效 JSON 业务响应则直接透传，不拉黑健康域名
  if (parsed) return { retryHost: false, data: parsed, status, ok: false };
  return {
    retryHost: true,
    error: isHtml ? `HTTP ${status} 返回 HTML/非 JSON` : `HTTP ${status} 非有效 JSON`,
  };
}

async function apiRequest(method, path, search = "", data, opts = {}) {
  const candidates = opts.strictSingleHost && opts.preferredHost
    ? [opts.preferredHost]
    : pickCandidateHosts(opts.preferredHost, opts.maxRetryHosts || MAX_RETRY_HOSTS);
  const startedAt = Date.now();
  const errors = [];

  for (let i = 0; i < candidates.length; i++) {
    const host = candidates[i];
    const remaining = TOTAL_BUDGET_MS - (Date.now() - startedAt);
    if (remaining < 1000) {
      errors.push(`${hostNameOf(host)}: 请求总预算耗尽`);
      break;
    }
    const url = `${host}${path}${search}`;
    const hostState = getHostState(host);
    const modesToTry = HAS_ENV_PROXY
      ? [hostState.useEnvProxy, !hostState.useEnvProxy]
      : [false];

    let lastFailureReason = "";
    for (let mIdx = 0; mIdx < modesToTry.length; mIdx++) {
      const useEnvProxy = modesToTry[mIdx];
      const remainingNow = TOTAL_BUDGET_MS - (Date.now() - startedAt);
      if (remainingNow < 800) {
        lastFailureReason = "请求总预算耗尽";
        break;
      }
      const timeout = Math.min(REQUEST_TIMEOUT_MS, remainingNow);
      try {
        const headers = buildHeaders(method, path, search, host);
        const options = {
          headers,
          timeout,
          proxy: useEnvProxy ? undefined : false,
          responseType: "text",
          transformResponse: [(d) => d],
          validateStatus: () => true,
        };
        const response =
          method === "GET"
            ? await _http.get(url, options)
            : await _http.post(url, data, {
                ...options,
                headers: { ...headers, "Content-Type": "application/json" },
              });
        const check = classifyHttpResponse(response);
        if (check.retryHost) {
          lastFailureReason = check.error;
          if (mIdx + 1 < modesToTry.length) {
            log(
              "🔀",
              useEnvProxy ? "代理受限切直连" : "直连受限切代理",
              hostNameOf(host),
              check.error
            );
            continue;
          }
          break;
        }
        hostState.useEnvProxy = useEnvProxy;
        captureCookies(response, host);
        if (!opts.retriedSign && isSignatureError(check.status, check.data)) {
          const prevKey = runtime.signKey;
          const refreshed = await refreshSignKey(host, useEnvProxy);
          if (refreshed && (refreshed !== prevKey || prevKey !== DEFAULT_SIGN_KEY)) {
            return await apiRequest(method, path, search, data, {
              ...opts,
              preferredHost: host,
              retriedSign: true,
            });
          }
        }
        recordHostSuccess(host);
        return { data: check.data, status: check.status, host };
      } catch (e) {
        lastFailureReason = text(e?.code || e?.message, "网络请求失败");
        if (mIdx + 1 < modesToTry.length) {
          log(
            "🔀",
            useEnvProxy ? "代理异常切直连" : "直连异常切代理",
            hostNameOf(host),
            lastFailureReason
          );
          continue;
        }
      }
    }

    recordHostFailure(host, lastFailureReason || "请求失败");
    errors.push(`${hostNameOf(host)}: ${lastFailureReason || "请求失败"}`);
    if (i + 1 < candidates.length) {
      log("🔁", "切换域名", hostNameOf(host), "→", hostNameOf(candidates[i + 1]), lastFailureReason);
    }
  }

  const summary = `所有线路请求失败 [${errors.join("; ")}]`;
  log("❌", path, summary);
  const err = new Error(summary);
  err.hostErrors = errors;
  throw err;
}

const apiGet = (path, search = "", opts) => apiRequest("GET", path, search, undefined, opts);
const apiPost = (path, search, data, opts) => apiRequest("POST", path, search, data, opts);

// ==================== 登录（按域名隔离） ====================
async function login(host) {
  if (!runtime.account || !runtime.password || !host) return false;
  try {
    const res = await apiPost(
      "/v1/users/password/login",
      "",
      { account: runtime.account, password: runtime.password },
      { preferredHost: host, strictSingleHost: true }
    );
    const state = getHostState(host);
    if (!res.data?.error && res.status >= 200 && res.status < 300 && state.cookies.size) {
      state.loggedIn = true;
      return true;
    }
    return false;
  } catch (e) {
    log("⚠️", "账号登录失败", hostNameOf(host), e.message);
    return false;
  }
}

async function anonymousLogin(host, retriedSign = false) {
  if (!host) return false;
  try {
    const hostState = getHostState(host);
    const headers = {
      ...buildHeaders("POST", "/v1/users/anonymous", "", host),
      "Content-Type": "application/json",
    };
    const response = await _http.post(
      `${host}/v1/users/anonymous`,
      { anonymous_id: `web_${randomUUID()}` },
      {
        headers,
        timeout: REQUEST_TIMEOUT_MS,
        proxy: hostState.useEnvProxy ? undefined : false,
        responseType: "text",
        transformResponse: [(d) => d],
        validateStatus: () => true,
      }
    );
    const status = Number(response?.status || 0);
    if (status === 200 || status === 201) {
      captureCookies(response, host);
      const state = getHostState(host);
      state.loggedIn = state.cookies.size > 0 || status === 200 || status === 201;
      recordHostSuccess(host);
      return state.loggedIn;
    }
    const rawBody = formatResponseText(response?.data);
    const parsed = parseJsonObject(rawBody);
    if (!retriedSign && isSignatureError(status, parsed)) {
      const prevKey = runtime.signKey;
      const refreshed = await refreshSignKey(host, hostState.useEnvProxy);
      if (refreshed && (refreshed !== prevKey || prevKey !== DEFAULT_SIGN_KEY)) {
        return await anonymousLogin(host, true);
      }
    }
    const reason =
      status === 403 && isCloudFrontGeoBlock(rawBody)
        ? "HTTP 403 (可能是代理出口被 CloudFront 地区限制)"
        : `HTTP ${status}`;
    log("⚠️", "匿名登录失败", hostNameOf(host), reason);
    return false;
  } catch (e) {
    log("⚠️", "匿名登录异常", hostNameOf(host), e.message);
    return false;
  }
}

async function ensureLogin(host) {
  if (!host) return false;
  const state = getHostState(host);
  if (state.loggedIn && state.cookies.size > 0) return true;
  return runtime.account && runtime.password ? login(host) : anonymousLogin(host);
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
    vod_id: text(card.variant_id || card.selected_variant_id || card.default_variant_id || card.id),
    vod_name: text(card.title || card.normalized_title),
    vod_pic: text(card.poster_url || card.backdrop_url || card.carousel_url),
    vod_remarks: text(card.latest_episode_label || card.remarks || card.episode_progress_text),
    vod_year: text(card.year),
    vod_area: text(card.area),
    vod_director: listOf(card.directors).join("、"),
    vod_actor: listOf(card.actors).join("、"),
    vod_content: text(card.content || card.description || card.blurb || card.summary),
  };
}

function buildHomeClassesAndFilters() {
  const classes = KINDS.map(([type_id, type_name]) => ({ type_id, type_name }));
  const currentYear = new Date().getFullYear();
  const yearOptions = [
    { n: "全部", v: "" },
    ...Array.from({ length: Math.max(10, currentYear - 1999) }, (_, idx) => {
      const y = String(currentYear - idx);
      return { n: y, v: y };
    }),
  ];
  const areaOptions = [
    { n: "全部", v: "" },
    ...AREAS.map((a) => ({ n: a, v: a })),
  ];
  const commonFilters = [
    {
      key: "sort",
      name: "排序",
      value: SORTS.map(([v, n]) => ({ n, v })),
    },
    {
      key: "window",
      name: "榜单",
      value: WINDOWS.map(([v, n]) => ({ n, v })),
    },
    {
      key: "area",
      name: "地区",
      value: areaOptions,
    },
    {
      key: "year",
      name: "年份",
      value: yearOptions,
    },
  ];
  const calendarFilters = [
    {
      key: "day",
      name: "星期",
      value: CALENDAR_DAYS.map(([v, n]) => ({ n, v })),
    },
    {
      key: "kind",
      name: "频道",
      value: CALENDAR_KINDS.map(([v, n]) => ({ n, v })),
    },
  ];
  const filters = {};
  for (const [tid] of KINDS) {
    filters[tid] = tid === "calendar" ? calendarFilters : commonFilters;
  }
  return { classes, filters };
}

// ==================== 首页 ====================
async function _home() {
  log("🏠", "首页");
  const { classes, filters } = buildHomeClassesAndFilters();
  try {
    const res = await apiGet(
      "/v1/feed/home",
      "?scope=public&mode=preview&sections=3&cards=12"
    );
    const sections = listOf(res.data?.sections);
    let target = sections.find(
      (s) => s.id === "feed_sec_everyone_watching" || s.type === "trend"
    );
    if (!target) target = sections.find((s) => listOf(s.cards).length);
    const list = listOf(target?.cards).map(parseCard);
    return { class: classes, filters, list };
  } catch (e) {
    log("❌", "首页推荐失败", e.message);
    return { class: classes, filters, list: [], error: e.message };
  }
}

// ==================== 分类与追剧表 ====================
function beijingWeekday() {
  const day = new Date(Date.now() + 8 * 60 * 60 * 1000).getUTCDay();
  return day === 0 ? 7 : day;
}

async function _categoryCalendar(page, ext) {
  if (page > 1) {
    return { page, pagecount: 1, limit: 50, total: 0, list: [] };
  }
  const parsedDay = parseInt(text(ext.day), 10);
  const weekday = parsedDay >= 1 && parsedDay <= 7 ? parsedDay : beijingWeekday();
  const rawKind = text(ext.kind, "all");
  const calKind = CALENDAR_GROUP_ORDER.includes(rawKind) ? rawKind : "all";
  const params = new URLSearchParams({
    week: "current",
    sort: "heat",
    kind: calKind,
  });
  if (calKind !== "all") {
    params.set("weekday", String(weekday));
    params.set("limit", "50");
  }
  try {
    const res = await apiGet("/v1/watch-calendar", `?${params.toString()}`);
    const days = listOf(res.data?.days);
    const dayObj = days.find((d) => Number(d?.weekday) === weekday) || days[0];
    const groups = dayObj?.groups || {};
    const rawCards =
      calKind === "all"
        ? CALENDAR_GROUP_ORDER.flatMap((k) => listOf(groups[k]?.preview))
        : listOf(groups[calKind]?.preview);

    // 补全同片不同版本偶发缺失的封面图
    for (const item of rawCards) {
      if (item?.poster_url || !item?.title || !item?.year) continue;
      const sibling = rawCards.find(
        (c) =>
          c?.poster_url &&
          c.title === item.title &&
          c.year === item.year &&
          c.content_kind === item.content_kind
      );
      if (sibling) item.poster_url = sibling.poster_url;
    }

    const seen = new Set();
    const list = [];
    for (const rawCard of rawCards) {
      const vod = parseCard(rawCard);
      if (!vod.vod_id || seen.has(vod.vod_id)) continue;
      seen.add(vod.vod_id);
      list.push(vod);
    }
    return { page: 1, pagecount: 1, limit: list.length || 50, total: list.length, list };
  } catch (e) {
    log("❌", "追剧表失败", e.message);
    return { page: 1, pagecount: 1, limit: 50, total: 0, list: [], error: e.message };
  }
}

async function _category(tid, pg, extend) {
  const page = pageOf(pg);
  const kind = text(tid || "all");
  const ext = extend && typeof extend === "object" ? extend : {};
  if (kind === "calendar") {
    return await _categoryCalendar(page, ext);
  }
  const sort = text(ext.sort, "trending");
  const params = new URLSearchParams({
    sort,
    page: String(page),
    limit: String(PAGE_LIMIT),
  });
  if (sort === "trending") {
    params.set("window", text(ext.window, "day"));
  }
  if (kind && kind !== "all") params.set("kind", kind);
  if (text(ext.year)) params.set("year", text(ext.year));
  if (text(ext.area)) params.set("area", text(ext.area));
  try {
    const res = await apiGet("/v1/browse/catalog", `?${params.toString()}`);
    const list = listOf(res.data?.cards).map(parseCard);
    const hasMore = Boolean(res.data?.pagination?.has_more);
    const pagecount = hasMore ? page + 1 : page;
    return { page, pagecount, limit: PAGE_LIMIT, total: pagecount * PAGE_LIMIT, list };
  } catch (e) {
    log("❌", "分类失败", e.message);
    return { page, pagecount: 1, limit: PAGE_LIMIT, total: 0, list: [], error: e.message };
  }
}

// ==================== 详情 ====================
async function fetchAllEpisodes(id, inline, preferredHost) {
  const episodes = [...inline];
  let offset = episodes.length;
  try {
    for (;;) {
      const res = await apiGet(
        `/v1/catalog/${encodeURIComponent(id)}/episodes`,
        `?limit=48&offset=${offset}`,
        { preferredHost }
      );
      const batch = listOf(res.data?.episodes);
      if (!batch.length) break;
      episodes.push(...batch);
      if (!res.data?.episode_pagination?.has_more) break;
      offset += batch.length;
    }
  } catch (e) {
    log("⚠️", "补全剧集失败", id, e.message);
  }
  return episodes;
}

async function _detail(ids) {
  const rawId = Array.isArray(ids) ? ids[0] : ids;
  const id = text(rawId);
  if (!id) return { list: [], error: "缺少影片 ID" };
  log("📄", "详情", id);
  try {
    const detailRes = await apiGet(`/v1/catalog/${encodeURIComponent(id)}`);
    const data = detailRes.data || {};
    const card = isPlainObject(data.card) ? data.card : data;
    const vodName = text(card.title || card.normalized_title);
    if (!vodName && !text(card.id)) {
      const msg = text(data.message || data.error, "详情返回空数据");
      return { list: [], error: msg };
    }

    let episodes = listOf(card.episodes);
    const episodeCount = Number(card.episode_count) || episodes.length;
    if (episodeCount > episodes.length) {
      episodes = await fetchAllEpisodes(id, episodes, detailRes.host);
    }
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
        "?view=compact",
        { preferredHost: detailRes.host }
      );
      lines = listOf(resolved.data?.line_options).filter(isOfficialLine);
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
    return { list: [], error: e.message };
  }
}

// ==================== 播放 ====================
async function resolveLine(ticket, preferredHost, retried = false) {
  let res = await apiPost(
    "/v1/playback/resolve-line",
    "?view=compact",
    { ticket },
    { preferredHost }
  );
  const needLogin =
    res.status === 401 || res.data?.code === "playback_user_session_required";
  if (needLogin && !retried) {
    const ok = await ensureLogin(res.host);
    if (ok) {
      res = await apiPost(
        "/v1/playback/resolve-line",
        "?view=compact",
        { ticket },
        { preferredHost: res.host }
      );
      if (
        (res.status === 401 || res.data?.code === "playback_user_session_required") &&
        res.host !== preferredHost
      ) {
        await ensureLogin(res.host);
        res = await apiPost(
          "/v1/playback/resolve-line",
          "?view=compact",
          { ticket },
          { preferredHost: res.host, strictSingleHost: true }
        );
      }
    }
  }
  return res.data?.line || {};
}

async function _play(flag, playUrl) {
  const id = text(playUrl);
  if (!id) {
    return { parse: 1, jx: 0, url: "", header: { "User-Agent": runtime.ua }, error: "缺少播放参数" };
  }
  const split = id.indexOf("@@");
  const token = split >= 0 ? id.slice(0, split) : id;
  const lineId = split >= 0 ? id.slice(split + 2) : "";
  try {
    const resolveRes = await apiGet(
      `/v1/playback/resolve/${encodeURIComponent(token)}`,
      "?view=compact"
    );
    const lines = listOf(resolveRes.data?.line_options);
    const usedHost = resolveRes.host;
    let resolvedUrl = "";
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
        resolvedUrl = target.url;
      } else {
        const ticket = text(target.url).replace("resolve://", "");
        if (ticket) {
          const resolved = await resolveLine(ticket, usedHost);
          if (resolved.url) resolvedUrl = resolved.url;
        }
      }
    }
    const official = lines.filter(isOfficialLine);
    const fallback = [...official, ...lines.filter((line) => !isOfficialLine(line))];
    if (!resolvedUrl) {
      const candidates = fallback.filter((line) => line.selected);
      for (const line of candidates.length ? candidates : fallback) {
        const ticket = text(line.url).replace("resolve://", "");
        if (!ticket) continue;
        const resolved = await resolveLine(ticket, usedHost);
        if (resolved.url) {
          resolvedUrl = resolved.url;
          break;
        }
      }
    }
    if (!resolvedUrl) {
      const direct = fallback.find(
        (line) => line.url_kind === "m3u8" && !line.resolve_required && line.url
      );
      if (direct) resolvedUrl = direct.url;
    }
    if (resolvedUrl) {
      return { parse: 0, jx: 0, url: resolvedUrl, header: { "User-Agent": runtime.ua } };
    }
    return {
      parse: 1,
      jx: 0,
      url: "",
      header: { "User-Agent": runtime.ua },
      error: "未解析到可用播放地址",
    };
  } catch (e) {
    log("❌", "播放失败", e.message);
    return { parse: 1, jx: 0, url: "", header: { "User-Agent": runtime.ua }, error: e.message };
  }
}

// ==================== 搜索 ====================
async function _search(wd, pg, quick) {
  const keyword = text(wd);
  const page = pageOf(pg);
  if (!keyword) {
    return { page, pagecount: 1, limit: PAGE_LIMIT, total: 0, list: [] };
  }
  try {
    const params = new URLSearchParams({
      q: keyword,
      page: String(page),
      limit: String(PAGE_LIMIT),
    });
    const res = await apiGet("/v1/browse/catalog", `?${params.toString()}`);
    const list = listOf(res.data?.cards).map(parseCard);
    const hasMore = Boolean(res.data?.pagination?.has_more);
    const pagecount = hasMore ? page + 1 : page;
    if (quick === "true" || quick === "1") list.length = Math.min(list.length, 10);
    return { page, pagecount, limit: PAGE_LIMIT, total: pagecount * PAGE_LIMIT, list };
  } catch (e) {
    log("❌", "搜索失败", e.message);
    return { page, pagecount: 1, limit: PAGE_LIMIT, total: 0, list: [], error: e.message };
  }
}

// ==================== 路由注册（Fastify T4）====================
const meta = {
  key: KEY,
  name: "[优]片帝4K",
  type: 4,
  api: "/video/pd4k",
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
    (fastifyLog || console.log)(`[片帝4K] ${msg}`);
  };

  // 初始化运行时配置与按域名状态
  runtime.hostStates = new Map();
  runtime.signKey = DEFAULT_SIGN_KEY;
  runtime.signKeyRefreshedAt = 0;
  runtime.signKeyPromise = null;
  runtime.account = "";
  runtime.password = "";

  const ext = opt && opt.ext ? opt.ext : {};
  runtime.preferDirect = ext.useProxy === true ? false : true;
  if (ext.signKey) runtime.signKey = text(ext.signKey, DEFAULT_SIGN_KEY);
  const customSingle = normalizeHost(ext.host);
  const customList = parseHosts(ext.hosts);
  const customPool = uniqueHosts([
    ...(customSingle ? [customSingle] : []),
    ...customList,
  ]);
  const strictHost = Boolean(ext.strictHost);

  if (strictHost && customPool.length) {
    runtime.hosts = customPool;
  } else {
    runtime.hosts = uniqueHosts([...customPool, ...DEFAULT_HOSTS]);
  }
  runtime.activeHost = runtime.hosts[0] || DEFAULT_HOST;

  if (ext.account) runtime.account = text(ext.account);
  if (ext.password) runtime.password = text(ext.password);
  if (ext.cookie) applyCookie(ext.cookie, runtime.activeHost);

  app.get(meta.api, async (req) => {
    const { t, ac, pg, ids, flag, play, wd, quick, extend } = req.query;
    try {
      if (play) return await _play(flag || "", play);
      if (wd) return await _search(wd, pg || "1", quick);
      if (ac === "detail") {
        if (t) {
          return await _category(t, pg || "1", decodeExtendQuery(req.query));
        }
        if (ids) {
          return await _detail(
            String(ids).split(",").map((s) => s.trim()).filter(Boolean)
          );
        }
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

  if (opt && Array.isArray(opt.sites)) opt.sites.push(meta);
  log(
    "🚀",
    meta.name,
    "加载完成",
    `active=${runtime.activeHost}`,
    `pool=${runtime.hosts.length}`,
    strictHost ? "strict=true" : "strict=false"
  );
};
