const PUB_URL = 'https://www.cycity.pro/';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
const REQUEST_TIMEOUT_MS = 10000;
const TOKEN_TTL_MS = 6 * 60 * 60 * 1000;
const PLAY_CACHE_TTL_MS = 2 * 60 * 1000;

let host = '';
let hostRoutes = [];
let token = '';
let tokenTime = 0;
let loginPromise = null;
let zonesCache = null;
let zonesCacheTime = 0;
const playUrlCache = new Map();
let playQueue = Promise.resolve();
let lastPlayReqAt = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function ensureHost(force = false) {
    if (!force && host) return host;
    const html = await (await fetch(PUB_URL, {
        headers: { 'User-Agent': UA },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })).text();
    const m = html.match(/const\s+PLATFORMS\s*=\s*(\[[\s\S]*?\]);/);
    if (!m) throw new Error('次元城发布页解析失败');
    const platforms = new Function('return ' + m[1] + ';')();
    const web = platforms.find(p => p.id === 'web');
    hostRoutes = ((web && web.routes) || [])
        .map(r => String((r && r.url) || '').replace(/\/+$/, ''))
        .filter(Boolean);
    host = hostRoutes[0] || '';
    if (!host) throw new Error('未获取到次元城主站地址');
    return host;
}

async function apiRequestRaw(path, dataObj = null, method = 'GET', { skipAuth = false, retriedAuth = false, retriedHost = false } = {}) {
    const base = await ensureHost();
    if (!skipAuth) await ensureToken();

    method = method.toUpperCase();
    let url = base + path.trim();
    const headers = {
        'User-Agent': UA,
        'x-app-name': 'cyc_web',
        'x-time-zone': 'Asia/Shanghai',
        'x-app-version': 'cycweb',
        'referer': base,
    };
    if (!skipAuth && token) headers['Authorization'] = token;

    const opts = { method, headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) };
    if (dataObj && typeof dataObj === 'object' && Object.keys(dataObj).length > 0) {
        if (method === 'GET') {
            const qs = Object.entries(dataObj)
                .filter(([, v]) => v !== null && v !== undefined && String(v).trim() !== '')
                .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
                .join('&');
            if (qs) url += (url.includes('?') ? '&' : '?') + qs;
        } else {
            headers['Content-Type'] = 'application/json';
            opts.body = JSON.stringify(dataObj);
        }
    }

    let resp;
    try {
        resp = await fetch(url, opts);
    } catch (err) {
        if (!retriedHost && hostRoutes.length > 1) {
            const nextIdx = (hostRoutes.indexOf(host) + 1) % hostRoutes.length;
            host = hostRoutes[nextIdx];
            return await apiRequestRaw(path, dataObj, method, { skipAuth, retriedAuth, retriedHost: true });
        }
        throw err;
    }

    const text = await resp.text();
    let json = null;
    try {
        json = JSON.parse(text);
    } catch {
        throw new Error(`次元城响应非 JSON (HTTP ${resp.status})`);
    }

    if (!skipAuth && !retriedAuth && (resp.status === 401 || json?.code === 401)) {
        await ensureToken(true);
        return await apiRequestRaw(path, dataObj, method, { skipAuth: false, retriedAuth: true, retriedHost });
    }

    return { status: resp.status, json };
}

async function apiRequest(path, dataObj = null, method = 'GET', skipAuth = false) {
    const { json } = await apiRequestRaw(path, dataObj, method, { skipAuth });
    return json ? json.data : null;
}

async function ensureToken(force = false) {
    if (!force && token && Date.now() - tokenTime < TOKEN_TTL_MS) return token;
    if (loginPromise) return await loginPromise;

    loginPromise = (async () => {
        try {
            const username = process.env.CYCITY_USER || 'chacuo1';
            const password = process.env.CYCITY_PASS || 'chacuo1';
            const res = await apiRequest('/api/auth/login', { username, password }, 'POST', true);
            if (res && res.token) {
                token = res.token;
                tokenTime = Date.now();
            }
            return token;
        } finally {
            loginPromise = null;
        }
    })();

    return await loginPromise;
}

async function init() { return {}; }

async function home() {
    if (!zonesCache || Date.now() - zonesCacheTime > 30 * 60 * 1000) {
        const res = await apiRequest('/api/video-zones');
        zonesCache = (res && res.list) || [];
        zonesCacheTime = Date.now();
    }
    const classes = [{ type_id: 'recommend', type_name: '推荐' }];
    const filters = {};

    zonesCache.forEach(z => {
        const tid = String(z.id);
        classes.push({ type_id: tid, type_name: z.name });
        const f = [];
        const cats = (z.filters && z.filters.categories) || [];
        const years = (z.filters && z.filters.years) || [];
        if (cats.length) {
            f.push({ key: 'class', name: '分类', value: [{ n: '全部', v: '' }, ...cats.map(c => ({ n: c, v: c }))] });
        }
        if (years.length) {
            f.push({ key: 'year', name: '年份', value: [{ n: '全部', v: '' }, ...years.map(y => ({ n: y, v: y }))] });
        }
        f.push({
            key: 'sort',
            name: '排序',
            value: [
                { n: '更新时间', v: 'update_time' },
                { n: '热度', v: 'hits' },
                { n: '评分', v: 'score' },
            ],
        });
        filters[tid] = f;
    });

    return { class: classes, filters };
}

async function category(inReq) {
    const tid = String(inReq.body.id);
    const pg = parseInt(inReq.body.page || '1', 10);
    const ext = inReq.body.filters || {};

    if (tid === 'recommend') {
        if (pg > 1) return { page: pg, pagecount: 1, list: [] };
        const res = await apiRequest('/api/index/recommend');
        const list = [];
        const seen = new Set();
        ((res && res.list) || []).forEach(group => {
            (group.videos || []).forEach(v => {
                if (!seen.has(v.video_id)) {
                    seen.add(v.video_id);
                    list.push({
                        vod_id: String(v.video_id),
                        vod_name: v.title,
                        vod_pic: v.cover_url,
                        vod_remarks: v.remarks || '已完结',
                    });
                }
            });
        });
        return { page: 1, pagecount: 1, list };
    }

    const res = await apiRequest('/api/videos', {
        page: pg,
        page_size: 24,
        zone_id: tid,
        tag: ext.class || '',
        year: ext.year || '',
        order_by: ext.sort || 'update_time',
    });
    const list = ((res && res.list) || []).map(v => ({
        vod_id: String(v.video_id),
        vod_name: v.title,
        vod_pic: v.cover_url,
        vod_remarks: v.remarks || '已完结',
    }));
    return { page: pg, pagecount: list.length >= 24 ? pg + 1 : pg, list };
}

async function detail(inReq) {
    const ids = Array.isArray(inReq.body.id) ? inReq.body.id : [inReq.body.id];
    const videos = [];

    for (const id of ids) {
        const info = await apiRequest(`/api/videos/${id}`);
        const playFrom = info.play_from || [];
        const tabs = [];
        const urls = [];

        for (const pf of playFrom) {
            tabs.push(pf.title || pf.code);
            const sections = [];
            const pageSize = 100;
            const res1 = await apiRequest(`/api/videos/${info.id}/sections`, {
                player_code: pf.code,
                page: 1,
                page_size: pageSize,
            });
            if (res1 && res1.list) {
                res1.list.forEach(s => sections.push(`${s.title}$${s.id}`));
                const total = (res1.pager && res1.pager.total) ? parseInt(res1.pager.total, 10) : sections.length;
                const totalPages = Math.ceil(total / pageSize);
                const extraPages = [];
                for (let p = 2; p <= totalPages; p++) extraPages.push(p);
                for (let i = 0; i < extraPages.length; i += 4) {
                    const batch = extraPages.slice(i, i + 4);
                    const batchResults = await Promise.all(
                        batch.map(p =>
                            apiRequest(`/api/videos/${info.id}/sections`, {
                                player_code: pf.code,
                                page: p,
                                page_size: pageSize,
                            })
                        )
                    );
                    batchResults.forEach(resN => {
                        if (resN && resN.list) resN.list.forEach(s => sections.push(`${s.title}$${s.id}`));
                    });
                }
            }
            urls.push(sections.join('#'));
        }

        videos.push({
            vod_id: String(info.id),
            vod_name: info.title || '',
            vod_pic: info.cover_url || '',
            vod_remarks: info.remarks || '已完结',
            type_name: (info.categories || []).join('/'),
            vod_content: (info.description || '').replace(/<[^>]*>/g, '').replace(/[\r\n]+/g, ' ').trim(),
            vod_play_from: tabs.join('$$$'),
            vod_play_url: urls.join('$$$'),
        });
    }
    return { list: videos };
}

async function fetchPlayUrlWithBackoff(secId) {
    const cached = playUrlCache.get(secId);
    if (cached && Date.now() < cached.exp) return cached.url;

    const delays = [0, 1400, 2600];
    let lastMsg = '';
    for (let i = 0; i < delays.length; i++) {
        if (delays[i] > 0) await sleep(delays[i]);
        const gap = Date.now() - lastPlayReqAt;
        if (gap < 600) await sleep(600 - gap);
        lastPlayReqAt = Date.now();

        const { status, json } = await apiRequestRaw(`/api/v2/sections/${secId}/play-url`);
        const url = (json && json.data && json.data.url) ? String(json.data.url) : '';
        if (url) {
            if (playUrlCache.size >= 100) {
                const oldest = playUrlCache.keys().next().value;
                if (oldest !== undefined) playUrlCache.delete(oldest);
            }
            playUrlCache.set(secId, { url, exp: Date.now() + PLAY_CACHE_TTL_MS });
            return url;
        }
        lastMsg = String((json && json.msg) || `HTTP ${status}`);
        if (status !== 429 && json?.code !== 429) break;
    }
    if (lastMsg) console.error(`[cycity play] section=${secId} ${lastMsg}`);
    return '';
}

async function play(inReq) {
    const secId = String(inReq.body.id || '').trim();
    if (!secId) return { parse: 0, url: '' };
    const hit = playUrlCache.get(secId);
    if (hit && Date.now() < hit.exp) return { parse: 0, url: hit.url };

    const task = playQueue.then(() => fetchPlayUrlWithBackoff(secId));
    playQueue = task.catch(() => '');
    const url = await task;
    return { parse: 0, url };
}

async function search(inReq) {
    const pg = parseInt(inReq.body.page || '1', 10);
    const res = await apiRequest('/api/videos/search', { q: inReq.body.wd || '', page: pg, page_size: 24 });
    const list = ((res && res.list) || []).map(v => ({
        vod_id: String(v.video_id),
        vod_name: v.title,
        vod_pic: v.cover_url,
        vod_remarks: v.remarks || '已完结',
    }));
    return { page: pg, pagecount: list.length >= 24 ? pg + 1 : pg, list };
}

export default {
    meta: { key: 'cycity', name: '[漫]次元城', type: 3 },
    api: async (fastify) => {
        fastify.post('/init', init);
        fastify.post('/home', home);
        fastify.post('/category', category);
        fastify.post('/detail', detail);
        fastify.post('/play', play);
        fastify.post('/search', search);
    },
};
