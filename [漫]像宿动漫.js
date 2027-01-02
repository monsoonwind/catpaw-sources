const HOST = 'https://anich.sends.eu.org';
const MOBILE_UA = 'app.anich Android 1.5.27';
const APP_TOKEN_PREFIX = '10,142,1,100,114,57,122,49,109,86,50,98,116,97,110,95,45,53,103,120,85,107,113,121,77,85,83,68,116,73,80,80,113,67,122,107,112,83,95,56,51,85,82,79,106,81,80,73,100,45,56,88,49,106,71,111,82,115,117,77,84,115,74,80,90,49,53,109,71,57,101,107,121,120,67,110,82,52,106,90,110,85,56,106,85,109,70,77,116,119,72,51,109,110,122,84,95,114,119,117,104,69,76,97,77,102,105,49,110,100,57,77,81,87,107,52,66,118,71,68,120,113,75,70,122,97,65,105,88,48,74,99,111,97,55,84,72,114,112,77,76,81,54,49,84';

const RECOMMEND_GROUPS = {
    rec_hot: '热门番剧',
    rec_jp: '日漫推荐',
    rec_cn: '国漫推荐',
    rec_us: '美漫推荐',
};
let clockOffsetMs = 0;

function buildSignHeader() {
    const hexTs = Math.floor(Date.now() + clockOffsetMs + 10000).toString(16);
    const tsBytes = Array.from(Buffer.from(hexTs, 'utf8'));
    return `${APP_TOKEN_PREFIX},18,${tsBytes.length},${tsBytes.join(',')}`;
}
// 分页游标缓存 & 接口响应缓存
const cursorCache = new Map();
const respCache = new Map();
const CACHE_TTL = 5 * 60 * 1000; // 缓存 5 分钟

// ==========================================
// 1. 底层 Protobuf 解码工具
// ==========================================
function createStream(input) {
    let bytes;
    if (input instanceof Uint8Array) {
        bytes = input;
    } else if (Array.isArray(input)) {
        bytes = new Uint8Array(input);
    } else if (input instanceof ArrayBuffer) {
        bytes = new Uint8Array(input);
    } else if (input && input.buffer instanceof ArrayBuffer) {
        bytes = new Uint8Array(input.buffer, input.byteOffset || 0, input.byteLength || input.buffer.byteLength);
    } else {
        throw new Error('Invalid input type for Protobuf Decoder');
    }
    return { bytes, offset: 0, limit: bytes.length };
}

function isEOF(e) { return e.offset >= e.limit; }

function readOffset(e, len) {
    const oldOffset = e.offset;
    if (oldOffset + len > e.limit) throw new Error('Read past limit');
    e.offset += len;
    return oldOffset;
}

function readByte(e) { return e.bytes[readOffset(e, 1)]; }

function skipBytes(e, len) {
    if (e.offset + len > e.limit) throw new Error('Skip past limit');
    e.offset += len;
}

function readVarint(e) {
    let res = 0, shift = 0, b;
    do {
        b = readByte(e);
        if (shift < 32) res |= (b & 127) << shift;
        shift += 7;
    } while (b & 128);
    return res;
}

function readString(e, length) {
    const start = readOffset(e, length);
    return Buffer.from(e.bytes.buffer, e.bytes.byteOffset + start, length).toString('utf8');
}

function readDouble(e) {
    const offset = readOffset(e, 8);
    const view = new DataView(e.bytes.buffer, e.bytes.byteOffset + offset, 8);
    return view.getFloat64(0, true);
}

function setScopedLimit(e) {
    const len = readVarint(e);
    const oldLimit = e.limit;
    e.limit = e.offset + len;
    return oldLimit;
}

function skipField(e, wireType) {
    switch (wireType) {
        case 0: while (readByte(e) & 128); break;
        case 1: skipBytes(e, 8); break;
        case 2: skipBytes(e, readVarint(e)); break;
        case 3:
            while (true) {
                const tag = readVarint(e);
                if ((tag & 7) === 4) break;
                skipField(e, tag & 7);
            }
            break;
        case 4: break;
        case 5: skipBytes(e, 4); break;
        default: throw new Error('Unimplemented wire type: ' + wireType);
    }
}

// 列表 / 搜索解码 (decodeU)
function parseItemA(e) {
    const res = {};
    while (!isEOF(e)) {
        const tag = readVarint(e);
        switch (tag >>> 3) {
            case 0: return res;
            case 1: res.id = readVarint(e) >>> 0; break;
            case 2: res.title = readString(e, readVarint(e)); break;
            case 3: res.episode = readVarint(e) >>> 0; break;
            case 4: res.episodes_total = readVarint(e) >>> 0; break;
            case 5: res.status = readString(e, readVarint(e)); break;
            case 6: res.date = readDouble(e); break;
            case 7: res.image = readString(e, readVarint(e)); break;
            case 8: res.tagline = readString(e, readVarint(e)); break;
            default: skipField(e, tag & 7);
        }
    }
    return res;
}

function decodeU(input) {
    const stream = createStream(input);
    const res = { data: [], prev: 0, next: 0 };
    while (!isEOF(stream)) {
        const tag = readVarint(stream);
        switch (tag >>> 3) {
            case 0: return res;
            case 1: {
                const savedLimit = setScopedLimit(stream);
                res.data.push(parseItemA(stream));
                stream.limit = savedLimit;
                break;
            }
            case 2: res.prev = readVarint(stream) >>> 0; break;
            case 3: res.next = readVarint(stream) >>> 0; break;
            default: skipField(stream, tag & 7);
        }
    }
    return res;
}

// 剧集列表解码 (decodeP)
function parseItemR(e) {
    const res = {};
    while (!isEOF(e)) {
        const tag = readVarint(e);
        switch (tag >>> 3) {
            case 0: return res;
            case 1: res.status = !!readByte(e); break;
            case 2: res.sort = readVarint(e) >>> 0; break;
            case 3: res.airdate = readDouble(e); break;
            case 4: res.duration = readVarint(e) >>> 0; break;
            case 7: res.image = readString(e, readVarint(e)); break;
            case 8: res.title = readString(e, readVarint(e)); break;
            case 9: res.overview = readString(e, readVarint(e)); break;
            default: skipField(e, tag & 7);
        }
    }
    return res;
}

function decodeP(input) {
    const stream = createStream(input);
    const res = { data: [] };
    while (!isEOF(stream)) {
        const tag = readVarint(stream);
        switch (tag >>> 3) {
            case 0: return res;
            case 1: {
                const savedLimit = setScopedLimit(stream);
                res.data.push(parseItemR(stream));
                stream.limit = savedLimit;
                break;
            }
            default: skipField(stream, tag & 7);
        }
    }
    return res;
}

// 最近更新解码 (decodeL)
function parseEpisodeL(e) {
    const res = {};
    while (!isEOF(e)) {
        const tag = readVarint(e);
        switch (tag >>> 3) {
            case 0: return res;
            case 1: res.status = !!readByte(e); break;
            case 2: res.id = readVarint(e) >>> 0; break;
            case 3: res.ep = readVarint(e) >>> 0; break;
            case 4: res.airdate = readDouble(e); break;
            case 5: res.duration = readVarint(e) >>> 0; break;
            case 6: res.image = readString(e, readVarint(e)); break;
            case 7: res.title = readString(e, readVarint(e)); break;
            case 8: res.name = readString(e, readVarint(e)); break;
            default: skipField(e, tag & 7);
        }
    }
    return res;
}

function decodeL(input) {
    const stream = createStream(input);
    const res = { data: [] };
    while (!isEOF(stream)) {
        const tag = readVarint(stream);
        switch (tag >>> 3) {
            case 0: return res;
            case 1: {
                const savedLimit = setScopedLimit(stream);
                res.data.push(parseEpisodeL(stream));
                stream.limit = savedLimit;
                break;
            }
            default: skipField(stream, tag & 7);
        }
    }
    return res;
}

// 播放地址解码 (decodeM)
function parseItemD(e) {
    const res = {};
    while (!isEOF(e)) {
        const tag = readVarint(e);
        switch (tag >>> 3) {
            case 0: return res;
            case 1: res.url = readString(e, readVarint(e)); break;
            case 2: res.sort = readVarint(e) >>> 0; break;
            case 3: res.type = readString(e, readVarint(e)); break;
            case 4: res.caption = readString(e, readVarint(e)); break;
            case 5: res.slug = readString(e, readVarint(e)); break;
            case 9: res.title = readString(e, readVarint(e)); break;
            default: skipField(e, tag & 7);
        }
    }
    return res;
}

function decodeM(input) {
    const stream = createStream(input);
    const res = { data: [] };
    while (!isEOF(stream)) {
        const tag = readVarint(stream);
        switch (tag >>> 3) {
            case 0: return res;
            case 1: {
                const savedLimit = setScopedLimit(stream);
                res.data.push(parseItemD(stream));
                stream.limit = savedLimit;
                break;
            }
            default: skipField(stream, tag & 7);
        }
    }
    return res;
}

// ==========================================
// 2. 网络请求封装（带超时、状态码校验、内存缓存）
// ==========================================
function getCache(key) {
    const hit = respCache.get(key);
    if (!hit) return null;
    if (Date.now() > hit.exp) {
        respCache.delete(key);
        return null;
    }
    return hit.val;
}

function setCache(key, val, ttl = CACHE_TTL) {
    if (respCache.size > 200) respCache.clear();
    respCache.set(key, { val, exp: Date.now() + ttl });
}

async function fetchSigned(url, headers = {}) {
    for (let attempt = 0; attempt < 2; attempt++) {
        const resp = await fetch(url, {
            headers: {
                ...headers,
                'User-Agent': MOBILE_UA,
                '_': buildSignHeader(),
            },
            signal: AbortSignal.timeout(10000),
        });
        const serverMs = Date.parse(resp.headers.get('Date') || '');
        if (Number.isFinite(serverMs)) clockOffsetMs = serverMs - Date.now();
        if (resp.status === 401 && attempt === 0) {
            await resp.body?.cancel();
            continue;
        }
        if (!resp.ok) throw new Error(`HTTP ${resp.status} for ${url}`);
        return resp;
    }
}

async function fetchJson(url, useCache = true) {
    if (useCache) {
        const cached = getCache('j:' + url);
        if (cached) return cached;
    }
    const resp = await fetchSigned(url, { 'Accept': 'application/json' });
    const data = await resp.json();
    if (useCache) setCache('j:' + url, data);
    return data;
}

async function fetchBytes(url, useCache = true) {
    if (useCache) {
        const cached = getCache('b:' + url);
        if (cached) return cached;
    }
    const resp = await fetchSigned(url);
    const bytes = new Uint8Array(await resp.arrayBuffer());
    if (useCache) setCache('b:' + url, bytes);
    return bytes;
}

// 带游标缓存的分页请求
async function fetchPagedU(cacheKey, targetPage, urlBuilder) {
    if (cursorCache.size > 200) cursorCache.clear();
    if (targetPage <= 1) {
        cursorCache.delete(cacheKey);
        const res = decodeU(await fetchBytes(urlBuilder(0)));
        if (res.next) cursorCache.set(cacheKey, { 2: res.next });
        return res;
    }

    let pageMap = cursorCache.get(cacheKey) || {};
    let skip = pageMap[targetPage];

    if (skip === undefined) {
        let curPage = 1;
        let curSkip = 0;
        while (curPage < targetPage) {
            const res = decodeU(await fetchBytes(urlBuilder(curSkip)));
            if (!res.next || res.next === curSkip) return { data: [], next: 0 };
            curSkip = res.next;
            curPage++;
            pageMap[curPage] = curSkip;
        }
        skip = curSkip;
        cursorCache.set(cacheKey, pageMap);
    }

    const res = decodeU(await fetchBytes(urlBuilder(skip)));
    if (res.next && res.next !== skip) {
        pageMap[targetPage + 1] = res.next;
        cursorCache.set(cacheKey, pageMap);
    }
    return res;
}

// ==========================================
// 3. 筛选配置构建
// ==========================================
async function fetchTagFilterOptions(tagType) {
    try {
        const tags = await fetchJson(`${HOST}/bangumi/tag?type=${encodeURIComponent(tagType)}&skip=0`);
        if (!Array.isArray(tags)) throw new Error('Invalid tag list response');
        const names = [...new Set(tags.map(item => item?.name)
            .filter(name => typeof name === 'string' && name.trim().length > 0))];
        return [{ n: '全部', v: '' }, ...names.map(n => ({ n, v: n }))];
    } catch (e) {
        console.error('[xiangsu tag filter error]', tagType, e.message);
        return [];
    }
}

function buildFilters(genreValues = [], markValues = []) {
    const currentYear = new Date().getFullYear();
    const yearValues = [{ n: '全部', v: '' }];
    for (let y = Math.max(currentYear + 1, 2027); y >= 1980; y--) {
        yearValues.push({ n: String(y), v: String(y) });
    }

    const typeValues = [
        { n: '全部', v: '' },
        { n: '正篇', v: 'tv' },
        { n: '剧场版', v: 'movie' },
        { n: '特别篇', v: 'sp' },
    ];

    const areaValues = [
        { n: '全部', v: '' },
        { n: '日语', v: 'ja' },
        { n: '国语', v: 'zh' },
        { n: '英语', v: 'en' },
        { n: '韩语', v: 'ko' },
        { n: '其他', v: 'other' },
    ];

    const yearFilter = { key: 'year', name: '年份', value: yearValues };
    const commonFilters = [
        { key: 'area', name: '语言', value: areaValues },
        yearFilter,
    ];

    return {
        all: [
            { key: 'type', name: '类型', value: typeValues },
            ...commonFilters,
            ...(genreValues.length ? [{ key: 'genre', name: '分类', value: genreValues }] : []),
            ...(markValues.length ? [{ key: 'mark', name: '标签', value: markValues }] : []),
        ],
        tv: commonFilters,
        movie: commonFilters,
        sp: [
            { key: 'area', name: '语言', value: areaValues.slice(0, 3) },
            yearFilter,
        ],
    };
}

// ==========================================
// 4. CatPaw-UZN 标准站源接口
// ==========================================
async function init() {
    return {};
}

async function home() {
    const [genreValues, markValues] = await Promise.all([
        fetchTagFilterOptions('genre'),
        fetchTagFilterOptions('mark'),
    ]);
    const classes = [
        ...Object.entries(RECOMMEND_GROUPS).map(([type_id, type_name]) => ({ type_id, type_name })),
        { type_id: 'latest', type_name: '更新' },
        { type_id: 'all', type_name: '全部' },
        { type_id: 'tv', type_name: '正篇' },
        { type_id: 'movie', type_name: '剧场版' },
        { type_id: 'sp', type_name: '特别篇' },
    ];
    return {
        class: classes,
        filters: buildFilters(genreValues, markValues),
    };
}

async function category(inReq) {
    const tid = inReq.body.id;
    const pg = parseInt(inReq.body.page || '1', 10);
    const extend = inReq.body.filters || {};

    try {
        if (Object.hasOwn(RECOMMEND_GROUPS, tid)) {
            if (pg > 1) return { page: pg, pagecount: 1, list: [] };
            const rec = await fetchJson(`${HOST}/bangumi/recommend`);
            const group = (rec.data || []).find(group => group.title === RECOMMEND_GROUPS[tid]);
            const list = (group?.list || []).map(item => ({
                vod_id: String(item.id),
                vod_name: item.title,
                vod_pic: item.image,
                vod_remarks: item.tagline || (item.episode
                    ? (item.status === 'finale' || item.episode === item.episodes_total
                        ? `全${item.episode}集` : `更新至${item.episode}集`)
                    : (item.episodes_total ? `共${item.episodes_total}集` : (item.status === 'finale' ? '已完结' : ''))),
            }));
            return { page: 1, pagecount: 1, list };
        }

        if (tid === 'latest') {
            if (pg > 1) return { page: pg, pagecount: 1, list: [] };
            const res = decodeL(await fetchBytes(`${HOST}/bangumi/latest?res=true`));
            const list = (res.data || []).map(v => ({
                vod_id: String(v.id),
                vod_name: v.title,
                vod_pic: v.image,
                vod_remarks: v.name || (v.ep ? `更新至第${v.ep}集` : ''),
            }));
            return { page: 1, pagecount: 1, list };
        }

        const type = tid === 'all' ? (extend.type || '') : tid;
        const area = extend.area || '';
        const year = extend.year || '';
        const genre = tid === 'all' ? (extend.genre || '') : '';
        const mark = tid === 'all' ? (extend.mark || '') : '';
        const cacheKey = 'cat_' + JSON.stringify([type, area, year, genre, mark]);

        const res = await fetchPagedU(cacheKey, pg, (skip) =>
            `${HOST}/bangumi/list?skip=${skip}&type=${encodeURIComponent(type)}&lang=${encodeURIComponent(area)}&year=${encodeURIComponent(year)}&genre=${encodeURIComponent(genre)}&mark=${encodeURIComponent(mark)}&res=true`
        );

        const list = (res.data || []).map(item => ({
            vod_id: String(item.id),
            vod_name: item.title,
            vod_pic: item.image,
            vod_remarks: item.tagline || (item.episode ? `更新至${item.episode}集` : ''),
        }));

        return {
            page: pg,
            pagecount: res.next ? pg + 1 : pg,
            list,
        };
    } catch (e) {
        console.error('[xiangsu category error]', e.message);
        return { page: pg, pagecount: pg, list: [] };
    }
}

async function detail(inReq) {
    const ids = Array.isArray(inReq.body.id) ? inReq.body.id : [inReq.body.id];
    const videos = [];

    for (const id of ids) {
        try {
            // 串行请求，避免并发触发服务端限流
            const info = await fetchJson(`${HOST}/bangumi/detail/${id}`);
            const epBytes = await fetchBytes(`${HOST}/bangumi/episodes/${id}`);

            const rawList = decodeP(epBytes).data || [];
            const validEpisodes = rawList
                .filter(item => item.status === true && item.sort !== undefined && item.sort !== null && !isNaN(item.sort))
                .sort((a, b) => a.sort - b.sort);

            const playUrls = validEpisodes.map(ep => {
                const epName = `第${ep.sort}集` + (ep.title ? ` ${ep.title}` : '');
                return `${epName}$${id}|${ep.sort}`;
            });

            let yearStr = '';
            if (info.airdate) {
                const d = new Date(info.airdate);
                if (!isNaN(d.getTime())) yearStr = String(d.getFullYear());
            }

            const content = (info.overview || '').replace(/<[^>]*>/g, '').replace(/[\r\n]+/g, ' ').trim();

            videos.push({
                vod_id: String(id),
                vod_name: info.title || '',
                vod_pic: info.image || '',
                vod_year: yearStr,
                vod_area: info.region || info.lang || '',
                vod_content: content || '暂无简介',
                vod_play_from: '像宿在线',
                vod_play_url: playUrls.join('#'),
            });
        } catch (e) {
            console.error('[xiangsu detail error]', id, e.message);
        }
    }

    return { list: videos };
}

async function play(inReq) {
    try {
        const [id, index] = String(inReq.body.id).split('|');
        // 播放地址不走缓存，避免链接失效
        const raw = await fetchJson(`${HOST}/vod/${id}/${index}`, false);

        if (!Array.isArray(raw) || raw.length === 0) {
            return { parse: 0, url: '' };
        }

        const playData = decodeM(raw).data || [];
        const decodedList = playData
            .filter(item => item.url && item.url.length > 4)
            .map((item, idx) => {
                const b64 = item.url.substring(0, 3) + item.url.substring(4);
                const realUrl = Buffer.from(b64, 'base64').toString('utf8');
                return {
                    name: `线路${idx + 1}·${item.slug || '默认'}`,
                    url: realUrl,
                };
            });

        if (decodedList.length === 0) {
            return { parse: 0, url: '' };
        }
        if (decodedList.length === 1) {
            return { parse: 0, url: decodedList[0].url };
        }

        const multiUrls = [];
        decodedList.forEach(item => {
            multiUrls.push(item.name, item.url);
        });
        return { parse: 0, url: multiUrls };
    } catch (e) {
        console.error('[xiangsu play error]', e.message);
        return { parse: 0, url: '' };
    }
}

async function search(inReq) {
    const wd = inReq.body.wd || '';
    const pg = parseInt(inReq.body.page || '1', 10);
    const cacheKey = `search_${wd}`;

    try {
        const res = await fetchPagedU(cacheKey, pg, (skip) =>
            `${HOST}/bangumi/search?keyword=${encodeURIComponent(wd)}&skip=${skip}&res=true`
        );

        const list = (res.data || []).map(item => ({
            vod_id: String(item.id),
            vod_name: item.title,
            vod_pic: item.image,
            vod_remarks: item.tagline || '',
        }));

        return {
            page: pg,
            pagecount: res.next ? pg + 1 : pg,
            list,
        };
    } catch (e) {
        console.error('[xiangsu search error]', e.message);
        return { page: pg, pagecount: pg, list: [] };
    }
}

export default {
    meta: {
        key: 'xiangsu',
        name: '[漫]像宿动漫',
        type: 3,
    },
    api: async (fastify) => {
        fastify.post('/init', init);
        fastify.post('/home', home);
        fastify.post('/category', category);
        fastify.post('/detail', detail);
        fastify.post('/play', play);
        fastify.post('/search', search);
    },
};
