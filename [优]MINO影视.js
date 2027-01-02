import crypto from 'crypto';

const FALLBACK_BASE = 'http://43.248.128.122:578';
const OSS_DOMAIN_URL = 'https://xmino.oss-cn-beijing.aliyuncs.com/domains-1.txt';
const VERSION_NAME = '1.0.23';
const VERSION_CODE = 10;

const DOMAIN_A = Buffer.from('50196b82bded45848cccbaf87881eacf60b914a53d1593d66fab69a1369bd795', 'hex');
const DOMAIN_C5 = Buffer.from('c269b925df4bb6c01e58037742d5241c', 'hex');
const DOMAIN_C6 = Buffer.from('994072cfe428331052495a814a2131c2', 'hex');
const DOMAIN_AAD = Buffer.from('license/domain-file-v1', 'utf8');

const deviceId = crypto.randomBytes(16).toString('hex');
let host = '';
let session = null;
let sessionPromise = null;
let homeCache = null;
let homeCacheTime = 0;

function deriveDomainKey() {
    const material = Buffer.concat([DOMAIN_A, Buffer.from('K', 'utf8'), Buffer.alloc(4)]);
    const h = crypto.createHash('sha256').update(material).digest();
    const key = Buffer.alloc(32);
    for (let i = 0; i < 16; i++) {
        key[i] = h[i] ^ DOMAIN_C5[i];
        key[i + 16] = h[i + 16] ^ DOMAIN_C6[i];
    }
    return key;
}

function decryptDomainFile(b64Text) {
    try {
        const clean = String(b64Text || '').replace(/\s+/g, '').replace(/^\uFEFF/, '');
        const raw = Buffer.from(clean, 'base64');
        if (raw.length < 29 || raw[0] !== 1) return null;
        const nonce = raw.subarray(1, 13);
        const ct = raw.subarray(13, raw.length - 16);
        const tag = raw.subarray(raw.length - 16);

        const decipher = crypto.createDecipheriv('chacha20-poly1305', deriveDomainKey(), nonce, { authTagLength: 16 });
        decipher.setAAD(DOMAIN_AAD);
        decipher.setAuthTag(tag);
        const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
        const dotIdx = plain.lastIndexOf('.');
        if (dotIdx <= 0) return null;

        let hdr = plain.substring(0, dotIdx).replace(/-/g, '+').replace(/_/g, '/');
        while (hdr.length % 4) hdr += '=';
        const doc = JSON.parse(Buffer.from(hdr, 'base64').toString('utf8'));
        return (doc.origins && doc.origins[0]) || null;
    } catch { return null; }
}

async function ensureHost() {
    if (host) return host;
    // 优先走 OSS（速度更稳），失败再试 API 域名和兜底 IP，均带 5 秒超时
    try {
        const b64oss = await (await fetch(OSS_DOMAIN_URL, {
            headers: { 'User-Agent': 'okhttp/4.12.0' },
            signal: AbortSignal.timeout(5000),
        })).text();
        const origin = decryptDomainFile(b64oss);
        if (origin) return (host = origin.replace(/\/+$/, ''));
    } catch {}

    try {
        const txt = await (await fetch(`${FALLBACK_BASE}/api/v1/service/domains`, {
            headers: { 'User-Agent': 'okhttp/4.12.0' },
            signal: AbortSignal.timeout(5000),
        })).text();
        let b64 = txt;
        try {
            const j = JSON.parse(txt);
            b64 = (j.data && j.data.domain_file) || j.domain_file || txt;
        } catch {}
        const origin = decryptDomainFile(b64);
        if (origin) return (host = origin.replace(/\/+$/, ''));
    } catch {}

    return (host = FALLBACK_BASE);
}

async function doInit() {
    const baseUrl = await ensureHost();
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.generateKeys();
    const clientPub = ecdh.getPublicKey('base64', 'uncompressed');

    const resp = await (await fetch(`${baseUrl}/api/v1/security/init`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'X-Device-Risk': '0',
            'User-Agent': 'okhttp/4.12.0',
        },
        body: JSON.stringify({
            platform: 'android',
            version: VERSION_NAME,
            device_id: deviceId,
            client_pub: clientPub,
            device_brand: 'Xiaomi',
            device_manufacturer: 'Xiaomi',
            device_model: 'M2012K11AC',
            sig_src: 'java',
        }),
        signal: AbortSignal.timeout(10000),
    })).json();

    if (resp.code !== 1 || !resp.data) throw new Error(`MINO init 失败: ${resp.msg || ''}`);
    const data = resp.data;
    const z = ecdh.computeSecret(Buffer.from(data.server_pub, 'base64'));
    const salt = Buffer.from(data.session_id, 'utf8');
    const signKey = Buffer.from(crypto.hkdfSync('sha256', z, salt, Buffer.from('bwv/apisec/ecdh-signkey/v1', 'utf8'), 32));
    const bodyKey = Buffer.from(crypto.hkdfSync('sha256', z, salt, Buffer.from('bwv/apisec/ecdh-bodykey/v1', 'utf8'), 32));

    const now = Math.floor(Date.now() / 1000);
    session = {
        baseUrl,
        sessionId: data.session_id,
        signKey,
        bodyKey,
        expiresIn: data.expires_in || 600,
        localTime: now,
        clockOffset: (data.server_time || now) - now,
    };
    return session;
}

async function getSession(force = false) {
    const now = Math.floor(Date.now() / 1000);
    if (!force && session && (now - session.localTime) < (session.expiresIn - 60)) return session;
    if (sessionPromise) return await sessionPromise;
    sessionPromise = doInit().finally(() => {
        sessionPromise = null;
    });
    return await sessionPromise;
}

function decryptPayload(b64, bodyKey) {
    const blob = Buffer.from(b64, 'base64');
    const iv = blob.subarray(0, 12);
    const ct = blob.subarray(12, blob.length - 16);
    const tag = blob.subarray(blob.length - 16);
    const decipher = crypto.createDecipheriv('aes-256-gcm', bodyKey, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

async function minoRequest(path, params = {}, method = 'GET', isRetry = false) {
    method = method.toUpperCase();
    const s = await getSession();
    const now = Math.floor(Date.now() / 1000) + s.clockOffset;
    const nonce = crypto.randomBytes(16).toString('hex');

    let url = s.baseUrl + path;
    let canonicalQuery = '';
    let bodyStr = '';
    let bodySha = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

    if (method === 'GET') {
        const qs = Object.entries(params)
            .filter(([, v]) => v !== null && v !== undefined && v !== '')
            .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
            .sort();
        if (qs.length) {
            canonicalQuery = qs.join('&');
            url += '?' + canonicalQuery;
        }
    } else {
        const bodyObj = {
            ...params,
            ver: VERSION_NAME,
            osType: 2,
            sysVer: '14',
            version_code: VERSION_CODE,
            device_id: params.device_id || deviceId,
            time: params.time || String(now),
        };
        bodyStr = JSON.stringify(bodyObj);
        bodySha = crypto.createHash('sha256').update(bodyStr, 'utf8').digest('hex');
    }

    const canonical = [method, path, canonicalQuery, bodySha, String(now), nonce, deviceId, s.sessionId, VERSION_NAME].join('\n');
    const sign = crypto.createHmac('sha256', s.signKey).update(canonical, 'utf8').digest('hex');

    const opts = {
        method,
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'User-Agent': 'okhttp/4.12.0',
            'X-Session-Id': s.sessionId,
            'X-Timestamp': String(now),
            'X-Nonce': nonce,
            'X-Sign': sign,
            'X-App-Version': VERSION_NAME,
            'X-Device-Id': deviceId,
            'X-Device-Risk': '0',
            'X-Version-Code': String(VERSION_CODE),
            'X-Body-Sha256': bodySha,
        },
        signal: AbortSignal.timeout(12000),
    };
    if (bodyStr) opts.body = bodyStr;

    const resp = await (await fetch(url, opts)).json();
    if (resp.data && resp.data.enc === 1 && resp.data.payload) {
        resp.data = JSON.parse(decryptPayload(resp.data.payload, s.bodyKey));
    }
    if (resp.code >= 4600 && resp.code <= 4609 && !isRetry) {
        await getSession(true);
        return await minoRequest(path, params, method, true);
    }
    if (resp.code !== 1) throw new Error(`MINO API ${resp.code}: ${resp.msg || ''}`);
    return resp.data;
}

function fmtDate(dt) {
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

function buildDailyDates() {
    const weekNames = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    const today = new Date();
    const todayStr = fmtDate(today);
    const opts = [{ n: '今天', v: todayStr }];
    for (let off = -3; off <= 3; off++) {
        if (off === 0) continue;
        const dt = new Date(today.getTime() + off * 86400000);
        const s = fmtDate(dt);
        opts.push({ n: `${weekNames[dt.getDay()]}(${s.slice(5)})`, v: s });
    }
    return opts;
}

async function init() { return {}; }

async function home() {
    // 缓存 30 分钟，保证首页秒开
    if (homeCache && Date.now() - homeCacheTime < 30 * 60 * 1000) return homeCache;

    const classes = [
        { type_id: 'home_rec', type_name: '首页推荐' },
    ];
    const filters = {
        home_rec: [
            {
                key: 'channel',
                name: '频道',
                value: [
                    { n: '推荐', v: 'home' },
                    { n: '剧集', v: 'JJ' },
                    { n: '动漫', v: 'DM' },
                    { n: '电影', v: 'DY' },
                    { n: '综艺', v: 'ZY' },
                    { n: '美剧', v: 'MJ' },
                ],
            },
        ],
    };

    try {
        // 先完成握手 + 并发拉取基础配置
        await getSession();
        const [f1Res, gfRes, rkRes, plRes] = await Promise.allSettled([
            minoRequest('/api/v1/category/filters', { type_id: 1 }),
            minoRequest('/api/v1/goodfilm/filters', {}),
            minoRequest('/api/v1/filter/ranking', { category: 'total' }),
            minoRequest('/api/v1/playlist/square/page', { category_page: 1, category_page_size: 20 }),
        ]);

        const toOpts = (arr) => [
            { n: '全部', v: '' },
            ...(arr || []).filter(x => x && x !== '全部').map(x => ({ n: String(x), v: String(x) })),
        ];

        // 1) 官方大类及各分类筛选（并发拉取，不阻塞）
        const f1 = f1Res.status === 'fulfilled' ? f1Res.value : {};
        const zones = (f1 && f1.categories) || [];
        const zoneFilterTasks = zones.map(z => {
            const tid = String(z.type_id);
            classes.push({ type_id: `cat_${tid}`, type_name: z.type_name });
            return tid === '1'
                ? Promise.resolve({ tid, data: f1 })
                : minoRequest('/api/v1/category/filters', { type_id: z.type_id })
                    .then(data => ({ tid, data }))
                    .catch(() => ({ tid, data: {} }));
        });
        const zoneFilters = await Promise.all(zoneFilterTasks);
        zoneFilters.forEach(({ tid, data }) => {
            const f = [];
            if ((data.classes || []).length) f.push({ key: 'class', name: '分类', value: toOpts(data.classes) });
            if ((data.areas || []).length) f.push({ key: 'area', name: '地区', value: toOpts(data.areas) });
            if ((data.langs || []).length) f.push({ key: 'lang', name: '语言', value: toOpts(data.langs) });
            if ((data.years || []).length) f.push({ key: 'year', name: '年份', value: toOpts(data.years) });
            if ((data.sorts || []).length) {
                f.push({ key: 'sort', name: '排序', value: data.sorts.map(s => ({ n: s.label, v: String(s.value) })) });
            }
            filters[`cat_${tid}`] = f;
        });

        // 2) 好片推荐
        classes.push({ type_id: 'goodfilm', type_name: '好片推荐' });
        const gf = gfRes.status === 'fulfilled' ? (gfRes.value || {}) : {};
        const gfFilters = [
            {
                key: 'type_id',
                name: '品类',
                value: [
                    { n: '全部', v: '' },
                    { n: '电影', v: '1' },
                    { n: '连续剧', v: '2' },
                    { n: '综艺', v: '3' },
                    { n: '动漫', v: '4' },
                ],
            },
        ];
        const themes = [...new Set((gf.classes || []).map(x => String(x.name || '')).filter(Boolean))];
        const gfAreas = (gf.areas || []).map(x => String(x.name || '')).filter(Boolean);
        const gfYears = (gf.years || []).map(x => String(x.name || '')).filter(Boolean);
        if (themes.length) gfFilters.push({ key: 'theme', name: '题材', value: toOpts(themes) });
        if (gfAreas.length) gfFilters.push({ key: 'area', name: '地区', value: toOpts(gfAreas) });
        if (gfYears.length) gfFilters.push({ key: 'year', name: '年份', value: toOpts(gfYears) });
        gfFilters.push({ key: 'sort', name: '排序', value: [{ n: '按评分', v: 'score' }, { n: '最新', v: 'time' }] });
        filters.goodfilm = gfFilters;

        // 3) 排行榜
        classes.push({ type_id: 'ranking', type_name: '排行榜' });
        const rk = rkRes.status === 'fulfilled' ? (rkRes.value || {}) : {};
        const rkCats = (rk.categories && rk.categories.length) ? rk.categories : [{ id: 'total', name: '总榜' }];
        filters.ranking = [
            { key: 'category', name: '榜单', value: rkCats.map(c => ({ n: String(c.name), v: String(c.id) })) },
        ];

        // 4) 片单广场（把所有主题片单 & 分类片单做成筛选器，直接展示片单内影片）
        const sq = plRes.status === 'fulfilled' ? (plRes.value || {}) : {};
        const plOptions = [];
        const seenPl = new Set();
        const addPl = (p) => {
            if (!p || !p.id || seenPl.has(String(p.id))) return;
            seenPl.add(String(p.id));
            plOptions.push({ n: String(p.title || `片单${p.id}`), v: String(p.id) });
        };
        (sq.theme_cards || []).forEach(addPl);
        (sq.category_playlists || []).forEach(addPl);
        if (plOptions.length) {
            classes.push({ type_id: 'playlist', type_name: '片单广场' });
            filters.playlist = [{ key: 'pid', name: '选择片单', value: plOptions }];
        }

        // 5) 追更日历
        classes.push({ type_id: 'daily', type_name: '追更日历' });
        filters.daily = [
            {
                key: 'channel',
                name: '频道',
                value: [
                    { n: '剧集', v: 'JJ' },
                    { n: '动漫', v: 'DM' },
                    { n: '综艺', v: 'ZY' },
                ],
            },
            { key: 'date', name: '日期', value: buildDailyDates() },
        ];

        homeCache = { class: classes, filters };
        homeCacheTime = Date.now();
    } catch (e) {
        console.error('[mino home error]', e.message);
    }

    return { class: classes, filters };
}

async function category(inReq) {
    const tid = String(inReq.body.id);
    const pg = parseInt(inReq.body.page || '1', 10);
    const ext = inReq.body.filters || {};

    try {
        // 1) 首页推荐
        if (tid === 'home_rec') {
            if (pg > 1) return { page: pg, pagecount: 1, list: [] };
            const ch = ext.channel || 'home';
            const list = [];
            const seen = new Set();
            if (ch === 'JJ') {
                const rk = await minoRequest('/api/v1/recommend/ranking', { channel_id: 'JJ', category_id: 0, page: 1, page_size: 24 });
                ((rk && rk.list) || []).forEach(it => {
                    if (it.id && !seen.has(String(it.id))) {
                        seen.add(String(it.id));
                        list.push({
                            vod_id: String(it.id),
                            vod_name: it.title || '',
                            vod_pic: it.coverUrl || it.coverUrlHorizontal || '',
                            vod_remarks: (it.tags || []).join('·') || String(it.year || ''),
                        });
                    }
                });
            } else {
                const groups = (await minoRequest('/api/v1/recommend/labels', { channel_id: ch, platform: 'android', caps: 'h5page' })) || [];
                (Array.isArray(groups) ? groups : []).forEach(g => {
                    (g.list || []).forEach(it => {
                        if (it && it.id && !seen.has(String(it.id))) {
                            seen.add(String(it.id));
                            list.push({
                                vod_id: String(it.id),
                                vod_name: it.title || '',
                                vod_pic: it.coverUrl || '',
                                vod_remarks: it.updateInfo || g.title || '',
                            });
                        }
                    });
                });
            }
            return { page: 1, pagecount: 1, list };
        }

        // 2) 好片推荐
        if (tid === 'goodfilm') {
            const params = { sort: ext.sort || 'score', page: pg, page_size: 20 };
            if (ext.type_id) params.type_id = ext.type_id;
            else if (ext.theme) params.theme = ext.theme;
            if (ext.area) params.area = ext.area;
            if (ext.year) params.year = ext.year;

            const res = await minoRequest('/api/v1/goodfilm/list', params);
            const list = ((res && res.videos) || []).map(v => ({
                vod_id: String(v.id),
                vod_name: v.title || '',
                vod_pic: v.coverUrl || '',
                vod_remarks: (v.score ? `${v.score}分 ` : '') + (v.typeName || ''),
            }));
            return { page: pg, pagecount: list.length >= 20 ? pg + 1 : pg, list };
        }

        // 3) 排行榜
        if (tid === 'ranking') {
            if (pg > 1) return { page: pg, pagecount: 1, list: [] };
            const res = await minoRequest('/api/v1/filter/ranking', { category: ext.category || 'total' });
            const list = ((res && res.list) || []).map(it => {
                const scoreLb = (it.labels || []).find(lb => lb.type === 'score');
                return {
                    vod_id: String(it.id),
                    vod_name: `${it.rank ? `[Top${it.rank}] ` : ''}${it.title || ''}`,
                    vod_pic: it.cover_url || it.cover_badge || '',
                    vod_remarks: scoreLb ? `★${scoreLb.value}` : (it.year_type_region || ''),
                };
            });
            return { page: 1, pagecount: 1, list };
        }

        // 4) 片单广场（展示选中片单内的影片）
        if (tid === 'playlist') {
            let pid = ext.pid;
            if (!pid && homeCache && homeCache.filters && homeCache.filters.playlist && homeCache.filters.playlist[0]) {
                const firstOpt = homeCache.filters.playlist[0].value[0];
                pid = firstOpt && firstOpt.v;
            }
            if (!pid) return { page: pg, pagecount: 1, list: [] };

            const det = await minoRequest('/api/v1/playlist/detail', { playlist_id: pid, page: pg, page_size: 20 });
            const list = ((det && det.movies) || []).map(m => ({
                vod_id: String(m.id),
                vod_name: m.title || '',
                vod_pic: m.cover_url || m.cover_url_horizontal || '',
                vod_remarks: (m.score != null ? `★${m.score} ` : '') + [m.type_name, m.year].filter(Boolean).join('·'),
            }));
            return { page: pg, pagecount: list.length >= 20 ? pg + 1 : pg, list };
        }

        // 5) 追更日历
        if (tid === 'daily') {
            if (pg > 1) return { page: pg, pagecount: 1, list: [] };
            const resp = await minoRequest('/api/v1/recommend/daily_update', {
                channel_id: ext.channel || 'JJ',
                date: ext.date || fmtDate(new Date()),
            });
            const list = ((resp && resp.todayUpdate) || []).map(x => ({
                vod_id: String(x.id),
                vod_name: x.title || '',
                vod_pic: x.coverUrl || x.pic || '',
                vod_remarks: x.updateInfo || (x.tags || []).join('·'),
            }));
            return { page: 1, pagecount: 1, list };
        }

        // 6) 官方大类筛选（cat_X）
        const typeId = parseInt(tid.replace(/^cat_/, ''), 10);
        const params = {
            type_id: typeId,
            sort: ext.sort || 'time',
            page: pg,
            page_size: 24,
        };
        if (ext.class) params.class = ext.class;
        if (ext.area) params.area = ext.area;
        if (ext.lang) params.lang = ext.lang;
        if (ext.year) params.year = ext.year;

        const res = await minoRequest('/api/v1/category/videos', params);
        const list = ((res && res.videos) || []).map(v => ({
            vod_id: String(v.vod_id),
            vod_name: v.vod_name || '',
            vod_pic: v.vod_pic || v.vod_pic_slide || v.vod_pic_thumb || '',
            vod_remarks: v.vod_remarks || (v.vod_score ? `★${v.vod_score}` : '已完结'),
        }));
        return { page: pg, pagecount: list.length >= 24 ? pg + 1 : pg, list };
    } catch (e) {
        console.error('[mino category error]', tid, e.message);
        return { page: pg, pagecount: pg, list: [] };
    }
}

async function detail(inReq) {
    const ids = Array.isArray(inReq.body.id) ? inReq.body.id : [inReq.body.id];
    const videos = [];

    for (const id of ids) {
        try {
            const res = await minoRequest('/api/v1/video/detail', { id });
            const info = res.vod_info || res;
            const players = (info && info.vod_url_with_player) || res.vod_url_with_player || [];

            let playFrom = '';
            let playUrl = '';
            if (players.length) {
                playFrom = players.map(p => p.name || '线路').join('$$$');
                playUrl = players.map(p => p.url || '').join('$$$');
            } else {
                playFrom = info.vod_play_from || '';
                playUrl = info.vod_play_url || '';
            }

            videos.push({
                vod_id: String(info.vod_id || id),
                vod_name: info.vod_name || '',
                vod_pic: info.vod_pic || '',
                vod_year: String(info.vod_year || ''),
                vod_area: info.vod_area || '',
                vod_director: info.vod_director || '',
                vod_actor: info.vod_actor || '',
                vod_remarks: info.vod_remarks || '',
                vod_content: String(info.vod_content || info.vod_blurb || '').replace(/<[^>]*>/g, '').trim(),
                vod_play_from: playFrom,
                vod_play_url: playUrl,
            });
        } catch (e) {
            console.error('[mino detail error]', id, e.message);
        }
    }
    return { list: videos };
}

async function play(inReq) {
    try {
        const res = await minoRequest('/api/v1/vod/ticket', { token: inReq.body.id }, 'POST');
        let ticketB64 = String(res.ticket || '').split('.')[0].replace(/-/g, '+').replace(/_/g, '/');
        while (ticketB64.length % 4) ticketB64 += '=';
        const parseres = JSON.parse(Buffer.from(ticketB64, 'base64').toString('utf8')).data;

        let parseApi = parseres.parse_api || '';
        if (!/^https?:\/\//i.test(parseApi)) {
            parseApi = (await ensureHost()) + parseApi;
        }

        const playdata = await (await fetch(parseApi + parseres.url, {
            headers: { 'User-Agent': 'okhttp/4.12.0' },
            signal: AbortSignal.timeout(12000),
        })).json();

        if (String(playdata.code) === '200' && playdata.url) {
            const result = { parse: 0, url: playdata.url };
            if (playdata.headers && typeof playdata.headers === 'object' && Object.keys(playdata.headers).length > 0) {
                const headers = { ...playdata.headers };
                const ref = headers.Referer || headers.referer;
                if (ref && /mgtv/i.test(ref)) {
                    delete headers.Referer;
                    delete headers.referer;
                }
                headers['User-Agent'] = 'VLC/3.0.25 LibVLC/3.0.25';
                delete headers['user-agent'];
                result.header = headers;
            }
            return result;
        }
        return { parse: 0, url: '' };
    } catch (e) {
        console.error('[mino play error]', e.message);
        return { parse: 0, url: '' };
    }
}

async function search(inReq) {
    const pg = parseInt(inReq.body.page || '1', 10);
    try {
        const res = await minoRequest('/api/v1/search', { wd: inReq.body.wd || '', page: pg, page_size: 20 });
        const list = ((res && res.hits) || []).map(it => ({
            vod_id: String(it.vod_id),
            vod_name: it.vod_name || '',
            vod_pic: it.vod_pic || '',
            vod_remarks: it.type_name || '',
        }));
        return { page: pg, pagecount: list.length >= 20 ? pg + 1 : pg, list };
    } catch (e) {
        console.error('[mino search error]', e.message);
        return { page: pg, pagecount: pg, list: [] };
    }
}

export default {
    meta: { key: 'mino_plus', name: '[优]MINO影视', type: 3 },
    api: async (fastify) => {
        fastify.post('/init', init);
        fastify.post('/home', home);
        fastify.post('/category', category);
        fastify.post('/detail', detail);
        fastify.post('/play', play);
        fastify.post('/search', search);
    },
};
