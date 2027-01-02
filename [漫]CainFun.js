import crypto from 'crypto';

const SERVER_LIST_URL = 'http://frontend-static.kurte.cn/server_list_v3.json';
const CF_SIG = '08:8B:1F:6F:4D:92:11:4C:B5:73:3E:29:1E:67:E6:95:D6:34:35:95:';
const CF_SECRET = 'sign-v2.cainfun.org';
const RSA_PUB_B64 = 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAqVC5iaVc/IX9NVB2uLeyXT19pJiSFDXEmBauh5Sx1KpFQQmkEhw7XQpJSMjMLnS8Do3s203LYiwZfT65Au4R70AnKzNIEoJmJYmt9+i29iZ67Sk4CFNb5aVskRBPXzgtqGQQtm8uUhh5OShjbZF7wD+WHOIV8iT7ILGol0YWQTWse5VHfDy614jEk6b8qIy6SP13WWOPObiuraQukeUr1eUb3kyhHgK2skfXuuSfz5LVR/0PKFRJecOu/JhZY+FjmYIiJSA1wbYROZBJhQ15Amp/JY7z1eI+usTYH6q1jVY3BcrM9rN3qKeSEOhrCP5llREZLiZ9QDVyQqZwKTKk4wIDAQAB';
const RSA_PEM = `-----BEGIN PUBLIC KEY-----\n${RSA_PUB_B64.match(/.{1,64}/g).join('\n')}\n-----END PUBLIC KEY-----`;

const BASE_HEADERS = {
    appversion: '2.0.1',
    platform: 'Phone-Android',
    'user-agent': 'Dart/3.13 (dart:io)',
};

let host = '';
let serverCandidates = [];
let token = '';
let tokenTime = 0;
let bootupPromise = null;
let classifyCache = null;

function rsaEncrypt(str) {
    return crypto.publicEncrypt(
        { key: RSA_PEM, padding: crypto.constants.RSA_PKCS1_PADDING },
        Buffer.from(str, 'utf8')
    ).toString('base64');
}

function parseData(text) {
    if (!text) return null;
    const s = String(text).trim();
    try { return JSON.parse(s); } catch {}
    try {
        const decipher = crypto.createDecipheriv('des-ecb', Buffer.from('cainfun@', 'utf8'), null);
        const dec = Buffer.concat([decipher.update(Buffer.from(s, 'base64')), decipher.final()]);
        return JSON.parse(dec.toString('utf8'));
    } catch {}
    return null;
}

async function fetchText(url, opts = {}) {
    const resp = await fetch(url, {
        ...opts,
        signal: AbortSignal.timeout(12000),
    });
    return await resp.text();
}

// 1:1 还原官方 bootup/v2 启动鉴权流程
async function bootupV2(force = false) {
    // 30 分钟内复用 token，避免频繁握手
    if (!force && host && token && Date.now() - tokenTime < 30 * 60 * 1000) return;
    if (bootupPromise) return await bootupPromise;

    bootupPromise = (async () => {
        try {
            if (!serverCandidates.length || (force && !host)) {
                const srvText = await fetchText(SERVER_LIST_URL, { headers: { 'User-Agent': 'okhttp/4.12.0' } });
                const srv = JSON.parse(srvText);
                serverCandidates = (Array.isArray(srv?.server) ? srv.server : [])
                    .map(u => String(u || '').replace(/\/+$/, ''))
                    .filter(Boolean);
            }
            const candidates = host
                ? [host, ...serverCandidates.filter(h => h !== host)]
                : serverCandidates;
            if (!candidates.length) throw new Error('CainFun 服务器列表为空');

            let lastErr = null;
            for (const candidateHost of candidates) {
                try {
                    // 1) public_key（无鉴权头）
                    try {
                        await fetchText(`${candidateHost}/public_key?t=${Date.now()}`, { headers: BASE_HEADERS });
                    } catch {}

                    // 2) system_config
                    try {
                        const ms = Date.now().toString();
                        const os = crypto.randomUUID();
                        const es = rsaEncrypt(`${os}&${ms}`);
                        await fetchText(`${candidateHost}/system_config?t=${ms}`, {
                            headers: { ...BASE_HEADERS, token: '', os, es },
                        });
                    } catch {}

                    // 3) POST /bootup/v2
                    const uuid = crypto.randomUUID();
                    const ms = Date.now();
                    const ts = String(ms);
                    const es = rsaEncrypt(`${uuid}&${ts}`);
                    const auth = rsaEncrypt(`${uuid}|${CF_SECRET}|${ts}`);
                    const paramsJson = JSON.stringify({
                        uuid,
                        auth,
                        timestamp: ms,
                        version: '1',
                        platform: 'phone-android',
                    });
                    const b64 = Buffer.from(paramsJson, 'utf8').toString('base64');
                    const bd = '----dio-boundary-2132997531';
                    const body = `${bd}\r\ncontent-disposition: form-data; name="params"\r\n\r\n${b64}\r\n${bd}--\r\n`;

                    const respText = await fetchText(`${candidateHost}/bootup/v2?t=${ts}`, {
                        method: 'POST',
                        headers: {
                            ...BASE_HEADERS,
                            es,
                            os: uuid,
                            'content-type': 'multipart/form-data; boundary=--dio-boundary-2132997531',
                        },
                        body,
                    });

                    const data = parseData(respText);
                    const newToken = (data && data.token) || (data && data.data && data.data.token) || '';
                    if (!newToken) throw new Error('CainFun bootup/v2 获取 token 失败');

                    host = candidateHost;
                    token = newToken;
                    tokenTime = Date.now();

                    // 4) 补全官方启动后的预热轨迹（并发、忽略错误）
                    Promise.allSettled([
                        resdata('/cainfun-api/system/update.json', true),
                        resdata('/cainfun-api/system/announcement/v2?platform=all', true),
                        resdata('/cainfun-api/system/announcement/v2?platform=Phone-Android', true),
                    ]).catch(() => {});
                    return;
                } catch (err) {
                    lastErr = err;
                }
            }
            throw lastErr || new Error('CainFun bootup/v2 获取 token 失败');
        } finally {
            bootupPromise = null;
        }
    })();

    return await bootupPromise;
}

async function resdata(path, isRetry = false) {
    await bootupV2(false);
    const t = Date.now().toString();
    const os = crypto.randomUUID();
    const es = rsaEncrypt(`${os}&${t}`);
    const sep = path.includes('?') ? '&' : '?';
    const url = `${host}${path}${sep}t=${t}`;

    const text = await fetchText(url, {
        headers: { ...BASE_HEADERS, token, os, es },
    });
    const json = parseData(text);
    const msg = String((json && json.msg) || '');

    // token 过期/签名失效时自动重新 bootup 并重试一次
    if (!isRetry && (!json || /签名|身份|过期/.test(msg))) {
        await bootupV2(true);
        return await resdata(path, true);
    }
    return json ? (json.data !== undefined ? json.data : json) : null;
}

function toArr(x) {
    if (!x) return [];
    if (Array.isArray(x)) return x;
    for (const k of ['data', 'list', 'videos', 'items', 'result', 'routes']) {
        if (Array.isArray(x[k])) return x[k];
    }
    return [];
}

function mapVideo(it) {
    const v = (it && it.video) ? it.video : it;
    const vid = v.id || v.video_id || it.video_id || it.id;
    return {
        vod_id: String(vid),
        vod_name: v.title || it.title || '',
        vod_pic: v.vertical_poster || v.horizontal_poster || it.cover_url || '',
        vod_remarks: v.note || it.sub_title || '',
    };
}

function uidFromToken(tok) {
    try {
        let p = tok.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
        while (p.length % 4) p += '=';
        const json = JSON.parse(Buffer.from(p, 'base64').toString('utf8'));
        return parseFloat(json.user_id) || 10;
    } catch { return 10; }
}

// 播放参数加密（时间戳为毫秒级 Date.now()）
function genPlayKey(vid, sort, liveSource) {
    const uid = uidFromToken(token);
    const plain = JSON.stringify({
        user_id: Number(uid),
        video_id: Number(vid),
        sort: Number(sort),
        live_source: Number(liveSource),
        timestamp: Date.now(),
    });
    const aesKey = crypto.createHash('sha256').update(token, 'utf8').digest();
    const hmacKey = crypto.createHash('sha512').update(CF_SIG, 'utf8').digest();
    const nonce = crypto.randomBytes(12);

    const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, nonce);
    const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    const body = Buffer.concat([nonce, ct, tag]);
    const mac = crypto.createHmac('sha256', hmacKey).update(body).digest();
    const all = Buffer.concat([body, mac]);

    return {
        key: encodeURIComponent(all.toString('base64')),
        auth: crypto.createHash('md5').update(`${plain}|${CF_SIG}`, 'utf8').digest('hex'),
    };
}

function isGoodPlayUrl(u) {
    return !!u && /\.m3u8(\?|$)/i.test(String(u));
}

async function init() { return {}; }

async function home() {
    const classes = [
        { type_id: 'recent', type_name: '最近更新' },
        { type_id: 'recommend', type_name: '热门推荐' },
        { type_id: 'random', type_name: '为你推荐' },
        { type_id: 'schedule', type_name: '排期表' },
        { type_id: 'classify', type_name: '分类筛选' },
    ];
    const filters = {
        schedule: [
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
                    { n: '周日', v: '7' },
                ],
            },
        ],
    };

    try {
        if (!classifyCache) {
            classifyCache = (await resdata('/cainfun-api/video/classify/init')) || {};
        }
        const toOpts = (arr) => [
            { n: '全部', v: '' },
            ...(arr || []).map(x => {
                const name = (x && typeof x === 'object') ? String(x.name || x.label || x.value) : String(x);
                const val = (x && typeof x === 'object' && x.value !== undefined) ? String(x.value) : name;
                return { n: name, v: val };
            }).filter(x => x.n !== '全部'),
        ];
        const f = [];
        if ((classifyCache.category || []).length) f.push({ key: 'category', name: '分类', value: toOpts(classifyCache.category) });
        if ((classifyCache.year || []).length) f.push({ key: 'year', name: '年份', value: toOpts(classifyCache.year) });
        filters.classify = f;
    } catch (e) {
        console.error('[cainfun home error]', e.message);
    }

    return { class: classes, filters };
}

async function category(inReq) {
    const tid = String(inReq.body.id);
    const pg = parseInt(inReq.body.page || '1', 10);
    const ext = inReq.body.filters || {};

    try {
        if (tid === 'recent') {
            if (pg > 1) return { page: pg, pagecount: 1, list: [] };
            const list = toArr(await resdata('/cainfun-api/video/recently_update')).map(mapVideo);
            return { page: 1, pagecount: 1, list };
        }
        if (tid === 'recommend') {
            if (pg > 1) return { page: pg, pagecount: 1, list: [] };
            const seen = new Set();
            const list = [];
            toArr(await resdata('/cainfun-api/video/recommend_video')).forEach(it => {
                const v = mapVideo(it);
                if (v.vod_id && !seen.has(v.vod_id)) {
                    seen.add(v.vod_id);
                    list.push(v);
                }
            });
            return { page: 1, pagecount: 1, list };
        }
        if (tid === 'random') {
            if (pg > 1) return { page: pg, pagecount: 1, list: [] };
            const list = toArr(await resdata('/cainfun-api/video/random_video')).map(mapVideo);
            return { page: 1, pagecount: 1, list };
        }
        if (tid === 'schedule') {
            if (pg > 1) return { page: pg, pagecount: 1, list: [] };
            const todayNum = new Date().getDay() === 0 ? 7 : new Date().getDay();
            const targetDay = ext.day ? parseInt(ext.day, 10) : todayNum;
            const res = toArr(await resdata('/cainfun-api/video/scheduling'));
            const matched = res.find(item => Number(item.day) === targetDay);
            const list = toArr(matched && matched.videos).map(v => ({
                vod_id: String(v.id),
                vod_name: v.title || '',
                vod_pic: v.vertical_poster || v.cycle_img || v.horizontal_poster || '',
                vod_remarks: [v.note, v.language, v.region].filter(Boolean).join(' | '),
            }));
            return { page: 1, pagecount: 1, list };
        }

        const cat = encodeURIComponent(ext.category || '');
        const year = encodeURIComponent(ext.year || '');
        const list = toArr(await resdata(`/cainfun-api/video/classify/search?category=${cat}&year=${year}&page=${pg - 1}`)).map(mapVideo);
        return { page: pg, pagecount: list.length > 0 ? pg + 1 : pg, list };
    } catch (e) {
        console.error('[cainfun category error]', e.message);
        return { page: pg, pagecount: pg, list: [] };
    }
}

async function detail(inReq) {
    const ids = Array.isArray(inReq.body.id) ? inReq.body.id : [inReq.body.id];
    const videos = [];

    for (const id of ids) {
        try {
            const det = await resdata(`/cainfun-api/video/detail/${id}`);
            // 行为轨迹校验：detail 后请求 comment
            try { await resdata(`/cainfun-api/video/comment/${id}?type=0&page=0&size=20`); } catch {}
            const routes = await resdata(`/cainfun-api/video/route/${id}`);

            const info = (det && det.video) ? det.video : (det || {});
            const routeArr = toArr(routes);

            const tabs = [];
            const urls = [];
            routeArr.forEach(r => {
                tabs.push(r.live_source_name || `线路${r.live_source}`);
                const eps = toArr(r.data).map(ep => `${ep.name || '未命名'}$${id}|${ep.sort}|${r.live_source}`);
                urls.push(eps.join('#'));
            });

            videos.push({
                vod_id: String(id),
                vod_name: info.title || '',
                vod_pic: info.vertical_poster || info.horizontal_poster || info.cover_url || '',
                vod_year: String(info.year || ''),
                vod_area: info.region || info.language || '',
                vod_remarks: info.note || '',
                vod_content: String(info.introduce || info.intro || '').replace(/<[^>]*>/g, '').trim(),
                vod_play_from: tabs.join('$$$'),
                vod_play_url: urls.join('$$$'),
            });
        } catch (e) {
            console.error('[cainfun detail error]', id, e.message);
        }
    }
    return { list: videos };
}

async function play(inReq) {
    try {
        await bootupV2(false);
        const [vid, sort, liveSource] = String(inReq.body.id).split('|');
        const initLs = Number(liveSource);
        let fallbackUrl = '';

        const tryRequestLine = async (tryLs) => {
            const ka = genPlayKey(vid, sort, tryLs);
            const res = await resdata(`/cainfun-api/anime/request_play_url?key=${ka.key}&auth=${ka.auth}`);
            return (res && res.play_line && res.play_line.url) ? String(res.play_line.url) : '';
        };

        // 优先直接请求目标线路，命中 m3u8 即返回，避免每次播放额外拉取一次 route 接口
        if (!isNaN(initLs)) {
            const url = await tryRequestLine(initLs);
            if (isGoodPlayUrl(url)) return { parse: 0, url };
            if (url) fallbackUrl = url;
        }

        // 仅在首选线路未拿到有效 m3u8 时，惰性拉取 route 候选线路依次兜底
        const candidates = [];
        try {
            const routes = toArr(await resdata(`/cainfun-api/video/route/${vid}`));
            routes.forEach(r => {
                const ls = Number(r && r.live_source);
                if (!isNaN(ls) && ls !== initLs && !candidates.includes(ls)) candidates.push(ls);
            });
        } catch {}

        for (const tryLs of candidates) {
            const url = await tryRequestLine(tryLs);
            if (url) {
                if (isGoodPlayUrl(url)) return { parse: 0, url };
                if (!fallbackUrl) fallbackUrl = url;
            }
        }
        return { parse: 0, url: fallbackUrl };
    } catch (e) {
        console.error('[cainfun play error]', e.message);
        return { parse: 0, url: '' };
    }
}

async function search(inReq) {
    const pg = parseInt(inReq.body.page || '1', 10);
    const key = encodeURIComponent(inReq.body.wd || '');
    try {
        const list = toArr(await resdata(`/cainfun-api/video/search?key=${key}&isStrict=0&page=${pg - 1}&size=27&preview=0`)).map(mapVideo);
        return { page: pg, pagecount: list.length >= 27 ? pg + 1 : pg, list };
    } catch (e) {
        console.error('[cainfun search error]', e.message);
        return { page: pg, pagecount: pg, list: [] };
    }
}

export default {
    meta: { key: 'cainfun', name: '[漫]CainFun', type: 3 },
    api: async (fastify) => {
        fastify.post('/init', init);
        fastify.post('/home', home);
        fastify.post('/category', category);
        fastify.post('/detail', detail);
        fastify.post('/play', play);
        fastify.post('/search', search);
    },
};
