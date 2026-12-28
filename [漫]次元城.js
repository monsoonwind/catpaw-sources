const PUB_URL = 'https://www.cycity.pro/';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';

let host = '';
let token = '';
let tokenDay = '';
let zonesCache = null;

async function ensureHost() {
    if (host) return host;
    const html = await (await fetch(PUB_URL, { headers: { 'User-Agent': UA } })).text();
    const m = html.match(/const\s+PLATFORMS\s*=\s*(\[[\s\S]*?\]);/);
    if (!m) throw new Error('次元城发布页解析失败');
    const platforms = new Function('return ' + m[1] + ';')();
    const web = platforms.find(p => p.id === 'web');
    host = (web && web.routes && web.routes[0] && web.routes[0].url || '').replace(/\/+$/, '');
    if (!host) throw new Error('未获取到次元城主站地址');
    return host;
}

async function apiRequest(path, dataObj = null, method = 'GET', skipAuth = false) {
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
    if (token) headers['Authorization'] = token;

    const opts = { method, headers };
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

    const json = await (await fetch(url, opts)).json();
    return json.data;
}

async function ensureToken() {
    const today = String(new Date().getDate());
    if (token && tokenDay === today) return token;
    const res = await apiRequest('/api/auth/login', { username: 'chacuo1', password: 'chacuo1' }, 'POST', true);
    if (res && res.token) {
        token = res.token;
        tokenDay = today;
    }
    return token;
}

async function init() { return {}; }

async function home() {
    if (!zonesCache) {
        const res = await apiRequest('/api/video-zones');
        zonesCache = (res && res.list) || [];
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
                for (let p = 2; p <= totalPages; p++) {
                    const resN = await apiRequest(`/api/videos/${info.id}/sections`, {
                        player_code: pf.code,
                        page: p,
                        page_size: pageSize,
                    });
                    if (resN && resN.list) resN.list.forEach(s => sections.push(`${s.title}$${s.id}`));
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

async function play(inReq) {
    const res = await apiRequest(`/api/v2/sections/${inReq.body.id}/play-url`);
    return { parse: 0, url: (res && res.url) || '' };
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
