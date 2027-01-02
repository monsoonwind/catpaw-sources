import crypto from 'crypto';
import http from 'http';
import https from 'https';
import tls from 'tls';
import zlib from 'zlib';

const API_HOST = 'https://api.xifanacg.com';
const BASE_KEY = 'sb_publishable_OBIVAWACIX6lPXrO98_z24_HcsmalkA';
const REGION = 'ap-southeast-1';

// 客户端可信握手固定参数
const NATIVE_SECRET_HEX = '37422394743b177db983a82ade9798f0d5f631eda16a229fd21b567943c13347';
const KEY_DERIVATION_SALT = 'xfdm/client-session/v1';
const KEY_ID = 'android-60200205-beta-gh-46210045387-1';
const PACKAGE_NAME = 'com.wuerp.ecshop.xfdm';
const VERSION_CODE = '60200205';
const CHANNEL = 'beta';
const CERT_SHA256 = '1ed0e22ecda333db7733e819d92661712a394f090c85354dec9a0c5733a56e21';

const installationId = crypto.randomUUID();
let sessionToken = '';
let sessionTime = 0;
let sessionPromise = null;

let homeDataCache = null;
let homeCacheTime = 0;
let weekCache = null;
let weekCacheTime = 0;
let transportMode = 'auto'; // 'auto' | 'direct' | 'proxy'

function getEnvProxyUrl() {
    if (process.env.NODE_USE_ENV_PROXY === '1') return '';
    const raw =
        process.env.HTTPS_PROXY ||
        process.env.https_proxy ||
        process.env.HTTP_PROXY ||
        process.env.http_proxy ||
        '';
    if (!raw || !/^https?:\/\//i.test(raw.trim())) return '';
    try {
        const u = new URL(raw.trim());
        return u.hostname && u.port ? u.toString() : '';
    } catch {
        return '';
    }
}

function decompressBody(buf, encoding) {
    const enc = String(encoding || '').toLowerCase();
    if (!buf.length || !enc || enc === 'identity') return buf;
    try {
        if (enc.includes('br') && typeof zlib.brotliDecompressSync === 'function') {
            return zlib.brotliDecompressSync(buf);
        }
        if (enc.includes('gzip')) return zlib.gunzipSync(buf);
        if (enc.includes('deflate')) {
            try { return zlib.inflateSync(buf); } catch { return zlib.inflateRawSync(buf); }
        }
    } catch {}
    return buf;
}

function requestViaHttpProxy(targetUrl, proxyUrl, opts = {}, timeoutMs = 10000, redirectCount = 0) {
    return new Promise((resolve, reject) => {
        if (redirectCount > 5) {
            reject(new Error('Too many redirects'));
            return;
        }
        const target = new URL(targetUrl);
        const proxy = new URL(proxyUrl);
        const method = String(opts.method || 'GET').toUpperCase();
        const reqHeaders = { 'Accept-Encoding': 'gzip, deflate, br', ...(opts.headers || {}) };
        const bodyBuf = opts.body ? Buffer.from(opts.body, 'utf8') : null;
        if (bodyBuf && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
            reqHeaders['Content-Length'] = String(bodyBuf.length);
        }

        let settled = false;
        let connectReq = null;
        let innerReq = null;
        let tunnelSocket = null;

        const finishErr = (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { connectReq?.destroy(); } catch {}
            try { innerReq?.destroy(); } catch {}
            try { tunnelSocket?.destroy(); } catch {}
            reject(err);
        };

        const timer = setTimeout(() => finishErr(new Error('Proxy request timeout')), timeoutMs);
        if (opts.signal) {
            if (opts.signal.aborted) {
                finishErr(opts.signal.reason || new Error('Aborted'));
                return;
            }
            opts.signal.addEventListener('abort', () => finishErr(opts.signal.reason || new Error('Aborted')), { once: true });
        }

        const handleResponse = (res) => {
            const status = res.statusCode || 0;
            const loc = res.headers.location;
            if (loc && [301, 302, 303, 307, 308].includes(status)) {
                res.resume();
                clearTimeout(timer);
                settled = true;
                const nextUrl = new URL(loc, target).toString();
                const nextOpts = status === 303 ? { ...opts, method: 'GET', body: undefined } : opts;
                requestViaHttpProxy(nextUrl, proxyUrl, nextOpts, timeoutMs, redirectCount + 1).then(resolve, reject);
                return;
            }
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('error', finishErr);
            res.on('end', () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                const decoded = decompressBody(Buffer.concat(chunks), res.headers['content-encoding']);
                const textVal = decoded.toString('utf8');
                resolve({
                    ok: status >= 200 && status < 300,
                    status,
                    async text() { return textVal; },
                });
            });
        };

        if (target.protocol === 'http:') {
            innerReq = http.request(
                {
                    host: proxy.hostname,
                    port: Number(proxy.port) || 80,
                    method,
                    path: target.toString(),
                    headers: { ...reqHeaders, Host: target.host },
                },
                handleResponse
            );
            innerReq.on('error', finishErr);
            if (bodyBuf) innerReq.write(bodyBuf);
            innerReq.end();
            return;
        }

        const targetPort = Number(target.port) || 443;
        const connectHeaders = { Host: `${target.hostname}:${targetPort}` };
        if (proxy.username || proxy.password) {
            const auth = Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64');
            connectHeaders['Proxy-Authorization'] = `Basic ${auth}`;
        }

        connectReq = (proxy.protocol === 'https:' ? https : http).request({
            host: proxy.hostname,
            port: Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80),
            method: 'CONNECT',
            path: `${target.hostname}:${targetPort}`,
            headers: connectHeaders,
        });
        connectReq.on('error', finishErr);
        connectReq.on('connect', (res, socket) => {
            tunnelSocket = socket;
            if (res.statusCode !== 200) {
                finishErr(new Error(`Proxy CONNECT HTTP ${res.statusCode}`));
                return;
            }
            const tlsSocket = tls.connect({
                socket,
                servername: target.hostname,
                ALPNProtocols: ['http/1.1'],
            });
            tlsSocket.on('error', finishErr);
            const singleUseAgent = new https.Agent({ keepAlive: false });
            singleUseAgent.createConnection = () => tlsSocket;
            innerReq = https.request(
                {
                    hostname: target.hostname,
                    port: targetPort,
                    method,
                    path: `${target.pathname}${target.search}`,
                    headers: reqHeaders,
                    agent: singleUseAgent,
                },
                handleResponse
            );
            innerReq.on('error', finishErr);
            if (bodyBuf) innerReq.write(bodyBuf);
            innerReq.end();
        });
        connectReq.end();
    });
}

async function smartFetch(url, opts = {}, timeoutMs = 12000) {
    const proxyUrl = getEnvProxyUrl();
    if (!proxyUrl) {
        return await fetch(url, { ...opts, signal: AbortSignal.timeout(timeoutMs) });
    }
    if (transportMode === 'proxy') {
        try {
            return await requestViaHttpProxy(url, proxyUrl, opts, timeoutMs);
        } catch (proxyErr) {
            const directResp = await fetch(url, { ...opts, signal: AbortSignal.timeout(timeoutMs) });
            transportMode = 'direct';
            return directResp;
        }
    }
    if (transportMode === 'direct') {
        try {
            return await fetch(url, { ...opts, signal: AbortSignal.timeout(timeoutMs) });
        } catch {
            const proxyResp = await requestViaHttpProxy(url, proxyUrl, opts, timeoutMs);
            transportMode = 'proxy';
            return proxyResp;
        }
    }

    // auto 模式：直连先行，1.5s 未响应或报错即并发启动本地代理竞速，胜出者锁定后续通道
    const directCtrl = new AbortController();
    const proxyCtrl = new AbortController();
    const directTimer = setTimeout(() => directCtrl.abort(new Error('Direct timeout')), timeoutMs);

    const directTask = fetch(url, { ...opts, signal: directCtrl.signal }).then((res) => ({
        mode: 'direct',
        res,
    }));
    const proxyTask = new Promise((resolve, reject) => {
        const hedgeTimer = setTimeout(() => {
            requestViaHttpProxy(url, proxyUrl, { ...opts, signal: proxyCtrl.signal }, timeoutMs)
                .then((res) => resolve({ mode: 'proxy', res }), reject);
        }, 1500);
        proxyCtrl.signal.addEventListener('abort', () => {
            clearTimeout(hedgeTimer);
            reject(new Error('Aborted'));
        }, { once: true });
        directTask.catch(() => {
            clearTimeout(hedgeTimer);
            if (!proxyCtrl.signal.aborted) {
                requestViaHttpProxy(url, proxyUrl, { ...opts, signal: proxyCtrl.signal }, timeoutMs)
                    .then((res) => resolve({ mode: 'proxy', res }), reject);
            }
        });
    });

    try {
        const winner = await Promise.any([directTask, proxyTask]);
        transportMode = winner.mode;
        if (winner.mode === 'direct') proxyCtrl.abort();
        else directCtrl.abort();
        return winner.res;
    } catch (aggErr) {
        const firstErr = aggErr?.errors?.[0];
        throw firstErr || aggErr;
    } finally {
        clearTimeout(directTimer);
    }
}

// ==========================================
// 1. 客户端会话鉴权 (Challenge -> Proof -> Exchange)
// ==========================================
function signCanonicalPayload(challenge, timestamp) {
    const canonical = [
        'v1',
        'scope=session',
        'key_id=' + KEY_ID,
        'challenge=' + challenge,
        'installation=' + installationId.toLowerCase(),
        'package=' + PACKAGE_NAME,
        'version_code=' + VERSION_CODE,
        'channel=' + CHANNEL,
        'cert_sha256=' + CERT_SHA256.toLowerCase(),
        'timestamp=' + timestamp,
    ].join('|');

    const derivedKey = crypto
        .createHmac('sha256', Buffer.from(NATIVE_SECRET_HEX, 'hex'))
        .update(KEY_DERIVATION_SALT, 'utf8')
        .digest();

    return crypto
        .createHmac('sha256', derivedKey)
        .update(canonical, 'utf8')
        .digest('hex')
        .toLowerCase();
}

async function ensureSession(force = false) {
    if (!force && sessionToken && Date.now() - sessionTime < 25 * 60 * 1000) {
        return sessionToken;
    }
    if (sessionPromise) return await sessionPromise;

    sessionPromise = (async () => {
        try {
            const chRes = await requestApi('POST', '/functions/v1/client-trust', {
                action: 'challenge',
                installation_id: installationId,
                key_id: KEY_ID,
                version_code: Number(VERSION_CODE),
                channel: CHANNEL,
                sdk_int: 30,
            }, false);

            if (!chRes || !chRes.ok || !chRes.challenge) {
                throw new Error('稀饭 Challenge 获取失败');
            }

            const timestamp = Math.floor(Date.now() / 1000);
            const proof = signCanonicalPayload(chRes.challenge, timestamp);

            const exRes = await requestApi('POST', '/functions/v1/client-trust', {
                action: 'exchange',
                installation_id: installationId,
                key_id: KEY_ID,
                version_code: Number(VERSION_CODE),
                channel: CHANNEL,
                sdk_int: 30,
                challenge: chRes.challenge,
                certificate_sha256: CERT_SHA256,
                proof,
                timestamp,
            }, false);

            if (!exRes || !exRes.session_token) {
                throw new Error('稀饭 session_token 换取失败');
            }

            sessionToken = exRes.session_token;
            sessionTime = Date.now();
            return sessionToken;
        } finally {
            sessionPromise = null;
        }
    })();

    return await sessionPromise;
}

// ==========================================
// 2. 通用请求封装
// ==========================================
function isEmptyVal(v) {
    if (v === null || v === undefined || v === '') return true;
    if (Array.isArray(v) && v.length === 0) return true;
    if (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0) return true;
    return false;
}

async function requestApi(method, path, dataObj = null, needAuth = true) {
    let url = API_HOST + path;
    const headers = {
        apikey: BASE_KEY,
        'User-Agent': 'xfdm-next app',
        'Content-Type': 'application/json',
    };
    if (needAuth !== false) {
        headers['Authorization'] = `Bearer ${BASE_KEY}`;
    }
    if (path.includes('/functions/v1/issue-android-playback')) {
        headers['X-Xfdm-Client-Session'] = sessionToken;
        headers['x-region'] = REGION;
    }

    const cleanData = {};
    if (dataObj && typeof dataObj === 'object') {
        for (const [k, v] of Object.entries(dataObj)) {
            if (!isEmptyVal(v)) cleanData[k] = v;
        }
    }

    const upperMethod = method.toUpperCase();
    const opts = {
        method: upperMethod,
        headers,
    };

    if (upperMethod === 'POST') {
        opts.body = JSON.stringify(cleanData);
    } else if (upperMethod === 'GET') {
        const qs = Object.entries(cleanData)
            .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
            .join('&');
        if (qs) url += (url.includes('?') ? '&' : '?') + qs;
    }

    const resp = await smartFetch(url, opts, 12000);
    const text = await resp.text();
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch {
        throw new Error(`HTTP ${resp.status}: ${text.slice(0, 120)}`);
    }
    if (!resp.ok && path.startsWith('/rest/')) {
        throw new Error(`HTTP ${resp.status}: ${parsed?.message || text.slice(0, 120)}`);
    }
    return parsed;
}

function formatRemarks(it) {
    if (it.is_finished) {
        return it.total_episodes ? `全${it.total_episodes}集` : '已完结';
    }
    return `更新至${it.current_episodes || 0}${it.total_episodes ? `/${it.total_episodes}` : ''}集`;
}

function mapAnime(it) {
    return {
        vod_id: String(it.id),
        vod_name: it.title || '',
        vod_pic: it.cover_url || '',
        vod_remarks: formatRemarks(it),
    };
}

async function getHomeData() {
    if (homeDataCache && Date.now() - homeCacheTime < 5 * 60 * 1000) {
        return homeDataCache;
    }
    homeDataCache = await requestApi('POST', '/rest/v1/rpc/get_homepage_full', { p_platform: 'client' });
    homeCacheTime = Date.now();
    return homeDataCache || {};
}

// ==========================================
// 3. 筛选配置
// ==========================================
function buildCategoryFilters() {
    const currentYear = new Date().getFullYear();
    const years = [{ n: '全部', v: '' }];
    for (let y = currentYear; y >= 2009; y--) {
        years.push({ n: String(y), v: String(y) });
    }
    years.push({ n: '更早', v: 'older' });

    const tags = [
        '小说改', '奇幻', '战斗', '漫画改', '校园', '原创', '恋爱', '日常',
        '百合', '后宫', '科幻', '游戏改', '悬疑', '冒险', '穿越', '音乐',
        '运动', '机战', '喜剧', '少年向', '推理', '少女向', '职场', '美食', '青年向',
    ];

    return [
        {
            key: 'format',
            name: '形式',
            value: [
                { n: '全部', v: '' },
                { n: 'TV 动画', v: 'tv' },
                { n: '剧场版', v: 'movie' },
                { n: 'OVA', v: 'ova' },
                { n: 'OAD', v: 'oad' },
                { n: 'Web 动画', v: 'web' },
                { n: '其他', v: 'other' },
            ],
        },
        {
            key: 'area',
            name: '状态',
            value: [
                { n: '全部', v: '' },
                { n: '连载中', v: 'false' },
                { n: '完结', v: 'true' },
            ],
        },
        { key: 'year', name: '年份', value: years },
        { key: 'tag', name: '标签', value: [{ n: '全部', v: '' }, ...tags.map(t => ({ n: t, v: t }))] },
        {
            key: 'sort',
            name: '排序',
            value: [
                { n: '综合', v: 'created_at' },
                { n: '热度', v: 'view_count' },
                { n: '评分', v: 'bangumi_score' },
                { n: '最新', v: 'release_date' },
            ],
        },
    ];
}

// ==========================================
// 4. CatPaw-UZN 标准站源接口
// ==========================================
async function init() {
    return {};
}

async function home() {
    const classes = [
        { type_id: 'recent_new', type_name: '热乎の新番' },
        { type_id: 'recent_old', type_name: '完结の旧番' },
        { type_id: 'recommend', type_name: '首页推荐' },
        { type_id: 'week', type_name: '追番周表' },
        { type_id: 'all', type_name: '分类筛选' },
    ];

    const filters = {
        week: [
            {
                key: 'day',
                name: '星期',
                value: [
                    { n: '今天', v: '' },
                    { n: '周一', v: '1' },
                    { n: '周二', v: '2' },
                    { n: '周三', v: '3' },
                    { n: '周四', v: '4' },
                    { n: '周五', v: '5' },
                    { n: '周六', v: '6' },
                    { n: '周日', v: '0' },
                ],
            },
        ],
        all: buildCategoryFilters(),
    };

    // 拉取首页高分合集，做成独立栏目 + 筛选器
    try {
        const homeData = await getHomeData();
        const seriesList = homeData.series_rating || [];
        if (seriesList.length) {
            classes.push({ type_id: 'series', type_name: '高分合集' });
            filters.series = [
                {
                    key: 'sid',
                    name: '合集',
                    value: seriesList.map(s => ({
                        n: `${s.title} (${s.anime_count || 0}部)`,
                        v: String(s.series_id),
                    })),
                },
            ];
        }
    } catch (e) {
        console.error('[xifan home error]', e.message);
    }

    return { class: classes, filters };
}

async function category(inReq) {
    const tid = String(inReq.body.id);
    const pg = parseInt(inReq.body.page || '1', 10);
    const ext = inReq.body.filters || {};

    try {
        if (tid === 'recent_new' || tid === 'recent_old' || tid === 'recommend') {
            if (pg > 1) return { page: pg, pagecount: 1, list: [] };
            const homeData = await getHomeData();
            const mapKey = {
                recent_new: 'recently_new',
                recent_old: 'recently_old',
                recommend: 'recommended',
            };
            const arr = homeData[mapKey[tid]] || [];
            return { page: 1, pagecount: 1, list: arr.map(mapAnime) };
        }

        if (tid === 'week') {
            if (pg > 1) return { page: pg, pagecount: 1, list: [] };
            if (!weekCache || Date.now() - weekCacheTime > 10 * 60 * 1000) {
                weekCache = await requestApi('GET', '/rest/v1/animes', {
                    update_weekday: 'not.is.null',
                    is_published: 'eq.true',
                    is_finished: 'not.is.true',
                    order: 'view_count.desc.nullslast',
                    select: 'id,title,cover_url,release_year,bangumi_score,is_finished,current_episodes,total_episodes,format,view_count,update_weekday',
                });
                weekCacheTime = Date.now();
            }
            const targetDay = ext.day !== undefined && ext.day !== '' ? parseInt(ext.day, 10) : new Date().getDay();
            const matched = (Array.isArray(weekCache) ? weekCache : []).filter(item =>
                targetDay === 0
                    ? (item.update_weekday === 0 || item.update_weekday === 7)
                    : item.update_weekday === targetDay
            );
            return { page: 1, pagecount: 1, list: matched.map(mapAnime) };
        }

        if (tid === 'series') {
            if (pg > 1) return { page: pg, pagecount: 1, list: [] };
            let sid = ext.sid;
            if (!sid) {
                const homeData = await getHomeData();
                sid = homeData.series_rating && homeData.series_rating[0] && String(homeData.series_rating[0].series_id);
            }
            if (!sid) return { page: 1, pagecount: 1, list: [] };

            const list = await requestApi('GET', '/rest/v1/animes', {
                series_id: `eq.${sid}`,
                is_published: 'eq.true',
                order: 'season_number.asc.nullslast,release_date.asc.nullslast,id.asc.nullslast',
                select: 'id,title,cover_url,release_year,bangumi_score,is_finished,current_episodes,total_episodes,region',
            });
            return { page: 1, pagecount: 1, list: (Array.isArray(list) ? list : []).map(mapAnime) };
        }

        // 分类筛选
        const res = await requestApi('POST', '/rest/v1/rpc/search_animes', {
            sort_by: ext.sort || 'created_at',
            filter_meta_tags: ext.tag ? [ext.tag] : [],
            filter_is_finished: ext.area || '',
            filter_format: ext.format || '',
            filter_release_year: ext.year || '',
            page_number: pg,
        });
        const arr = Array.isArray(res) ? res : [];
        return {
            page: pg,
            pagecount: arr.length > 0 ? pg + 1 : pg,
            list: arr.map(mapAnime),
        };
    } catch (e) {
        console.error('[xifan category error]', tid, e.message);
        return { page: pg, pagecount: pg, list: [] };
    }
}

async function detail(inReq) {
    const ids = Array.isArray(inReq.body.id) ? inReq.body.id : [inReq.body.id];
    const videos = [];

    for (const id of ids) {
        try {
            const res = await requestApi('POST', '/rest/v1/rpc/get_anime_detail', { p_id: id });
            const movie = (res && res.anime) || {};
            const sources = (res && res.sources) || [];

            const tabs = [];
            const urls = [];
            sources.forEach(s => {
                tabs.push(s.name || s.code || '默认线路');
                const eps = (s.episodes || []).map(ep => {
                    const epTitle = ep.kind === 'movie'
                        ? `剧场版${ep.title ? ' ' + ep.title : ''}`
                        : `第${ep.episode_number}集`;
                    return `${epTitle}$${s.code}|${ep.id}`;
                });
                urls.push(eps.join('#'));
            });

            videos.push({
                vod_id: String(id),
                vod_name: movie.title || '',
                vod_pic: movie.cover_url || '',
                vod_year: String(movie.release_year || ''),
                vod_area: movie.region || '',
                vod_director: movie.director || '',
                vod_actor: Array.isArray(movie.actors) ? movie.actors.join(' / ') : '',
                type_name: Array.isArray(movie.meta_tags) ? movie.meta_tags.join(' ') : '',
                vod_remarks: formatRemarks(movie),
                vod_content: String(movie.description || '').trim(),
                vod_play_from: tabs.join('$$$'),
                vod_play_url: urls.join('$$$'),
            });
        } catch (e) {
            console.error('[xifan detail error]', id, e.message);
        }
    }

    return { list: videos };
}

function parseM3U8Master(content, baseUrl) {
    const pairs = [];
    const lines = String(content || '').split(/\r?\n/);
    let currentRes = null;
    const resRegex = /RESOLUTION[=:]\s*\d+x(\d+)/i;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        if (line.startsWith('#EXT-X-STREAM-INF')) {
            const m = line.match(resRegex);
            currentRes = m ? `${m[1]}P` : '默认';
        } else if (!line.startsWith('#') && currentRes !== null) {
            const absUrl = /^https?:\/\//i.test(line) ? line : new URL(line, baseUrl).href;
            pairs.push(currentRes, absUrl);
            currentRes = null;
        }
    }
    return pairs;
}

async function callPlayback(action, epid, isRetry = false) {
    await ensureSession(false);
    const res = await requestApi('POST', '/functions/v1/issue-android-playback', {
        action,
        episode_id: Number(epid),
    });
    // 若会话过期导致鉴权失败，强制刷新 session_token 重试一次
    if (!isRetry && res && res.ok === false && /session|auth|token|expired|unauthorized/i.test(JSON.stringify(res))) {
        await ensureSession(true);
        return await callPlayback(action, epid, true);
    }
    return res;
}

async function play(inReq) {
    try {
        const [code, epid] = String(inReq.body.id).split('|');

        const getFallbackUrl = async () => {
            const ys = await callPlayback('fallback', epid);
            if (!ys) return '';
            const matched = Array.isArray(ys.candidates)
                ? ys.candidates.find(item => item.source_code === code)
                : null;
            return (matched && matched.url) || ys.url || '';
        };

        const hls = await callPlayback('hls', epid);
        if (!hls || hls.ok === false || !hls.url) {
            return { parse: 0, url: await getFallbackUrl() };
        }

        // 解析多清晰度 M3U8，返回 [1080P, url1, 720P, url2...]
        try {
            const m3u8Text = await (await smartFetch(hls.url, {
                headers: { 'User-Agent': 'xfdm-next app' },
            }, 10000)).text();

            const multiUrls = parseM3U8Master(m3u8Text, hls.url);
            if (multiUrls.length >= 2) {
                return { parse: 0, url: multiUrls.length === 2 ? multiUrls[1] : multiUrls };
            }
        } catch {}

        // 解析不出多清晰度时走备用源，备用源为空再兜底返回原 HLS 地址
        const fbUrl = await getFallbackUrl();
        return { parse: 0, url: fbUrl || hls.url };
    } catch (e) {
        console.error('[xifan play error]', e.message);
        return { parse: 0, url: '' };
    }
}

async function search(inReq) {
    const pg = parseInt(inReq.body.page || '1', 10);
    try {
        const res = await requestApi('POST', '/rest/v1/rpc/search_animes', {
            search_term: inReq.body.wd || '',
            page_number: pg,
            items_per_page: 24,
            sort_by: 'created_at',
            sort_order: 'desc',
        });
        const arr = Array.isArray(res) ? res : [];
        return {
            page: pg,
            pagecount: arr.length >= 24 ? pg + 1 : pg,
            list: arr.map(mapAnime),
        };
    } catch (e) {
        console.error('[xifan search error]', e.message);
        return { page: pg, pagecount: pg, list: [] };
    }
}

export default {
    meta: { key: 'xifan_next', name: '[漫]稀饭Next', type: 3 },
    api: async (fastify) => {
        fastify.post('/init', init);
        fastify.post('/home', home);
        fastify.post('/category', category);
        fastify.post('/detail', detail);
        fastify.post('/play', play);
        fastify.post('/search', search);
    },
};
