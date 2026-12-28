import crypto from 'crypto';

const CONFIG_URL = 'https://b4e2ef27af2dec0e.ho9.cc/app.php';
const HMAC_KEY_HEX = '9b3d7a1c5e2f8042b6491738cad55e6f1247a90b3e5c8d614f2a8b7d39c0e5a2';
const AES_KEY = Buffer.from('ailooopppqqqrwvv', 'utf8');
const AES_IV = Buffer.from('1348887625683652', 'utf8');

let host = '';
let typesCache = null;

async function ensureInit() {
    if (host && typesCache) return;
    if (!host) {
        const cfg = await (await fetch(CONFIG_URL)).json();
        host = String(cfg.url || '').replace(/\/+$/, '');
    }
    if (!typesCache) {
        typesCache = await (await fetch(`${host}/api.php/Appapi/vod?pg=1&limit=20&by=time&show=1`)).json();
    }
}

function rand8() {
    const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    let s = '';
    for (let i = 0; i < 8; i++) s += chars[Math.floor(Math.random() * chars.length)];
    return s;
}

function decryptUrl(b64) {
    const decipher = crypto.createDecipheriv('aes-128-cbc', AES_KEY, AES_IV);
    return Buffer.concat([decipher.update(Buffer.from(b64, 'base64')), decipher.final()]).toString('utf8');
}

async function init() { return {}; }

async function home() {
    await ensureInit();
    const classes = (typesCache.class || []).map(c => ({
        type_id: String(c.type_id),
        type_name: c.type_name,
    }));

    const commonFilters = [];
    if ((typesCache.types || []).length) {
        commonFilters.push({
            key: 'class',
            name: '类型',
            value: [{ n: '全部', v: '' }, ...typesCache.types.map(t => ({ n: t, v: t }))],
        });
    }
    if ((typesCache.years || []).length) {
        commonFilters.push({
            key: 'year',
            name: '年份',
            value: [{ n: '全部', v: '' }, ...typesCache.years.map(y => ({ n: y, v: y }))],
        });
    }
    commonFilters.push({
        key: 'sort',
        name: '排序',
        value: [
            { n: '最新', v: 'time' },
            { n: '最热', v: 'hits' },
            { n: '评分', v: 'score' },
            { n: '最赞', v: 'up' },
        ],
    });

    const filters = {};
    classes.forEach(c => { filters[c.type_id] = commonFilters; });
    return { class: classes, filters };
}

async function category(inReq) {
    await ensureInit();
    const tid = inReq.body.id;
    const pg = parseInt(inReq.body.page || '1', 10);
    const ext = inReq.body.filters || {};
    const sort = ext.sort || 'time';
    const year = encodeURIComponent(ext.year || '');
    const cls = encodeURIComponent(ext.class || '');

    const res = await (await fetch(`${host}/api.php/Appapi/vod?pg=${pg}&limit=20&by=${sort}&t=${tid}&year=${year}&type=${cls}`)).json();
    const list = (res.list || []).map(it => ({
        vod_id: String(it.vod_id),
        vod_name: it.vod_name,
        vod_pic: it.vod_pic || it.vod_pic_thumb,
        vod_remarks: it.vod_remarks || '',
    }));
    return { page: pg, pagecount: list.length >= 20 ? pg + 1 : pg, list };
}

async function detail(inReq) {
    await ensureInit();
    const ids = Array.isArray(inReq.body.id) ? inReq.body.id : [inReq.body.id];
    const videos = [];

    for (const id of ids) {
        const res = await (await fetch(`${host}/api.php/Appapi/vod?ids=${id}`)).json();
        const it = (res.list && res.list[0]) || {};
        const parseApi = it.parse_api || '';

        // 把 parse_api 拼进每集 URL，供 play 接口使用
        const playUrls = (it.vod_play_url || '').split('$$$').map(group =>
            group.split('#').filter(Boolean).map(ep => {
                const [name, url] = ep.split('$');
                return `${name}$${parseApi}${url}`;
            }).join('#')
        ).join('$$$');

        videos.push({
            vod_id: String(it.vod_id || id),
            vod_name: it.vod_name || '',
            vod_pic: it.vod_pic || '',
            vod_director: it.vod_director || '',
            vod_area: it.vod_area || '',
            type_name: it.vod_class || '',
            vod_remarks: it.vod_remarks || '',
            vod_content: (it.vod_blurb || '').trim(),
            vod_play_from: it.vod_play_from || '',
            vod_play_url: playUrls,
        });
    }
    return { list: videos };
}

async function play(inReq) {
    const input = String(inReq.body.id || '');
    const pathAndQuery = input.replace(/^https?:\/\/[^/]+/, '');
    const ts = Math.floor(Date.now() / 1000).toString();
    const noce = rand8();
    const msg = `v1\n${ts}\n${noce}\nGET\n${pathAndQuery}`;

    const sig = crypto
        .createHmac('sha256', Buffer.from(HMAC_KEY_HEX, 'hex'))
        .update(msg, 'utf8')
        .digest('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');

    const res = await (await fetch(input, {
        headers: {
            'User-Agent': 'LMMClient/1.0.0 (lmmzx; Android 13; Scale/2.75)',
            'Authorization': `LMMv1 ${ts}.${noce}.${sig}`,
            'Referer': input,
        },
    })).json();

    if (String(res.code) === '200' && res.url) {
        return { parse: 0, url: decryptUrl(res.url) };
    }
    return { parse: 0, url: '' };
}

async function search(inReq) {
    await ensureInit();
    const pg = parseInt(inReq.body.page || '1', 10);
    const wd = encodeURIComponent(inReq.body.wd || '');
    const res = await (await fetch(`${host}/api.php/Appapi/vod?wd=${wd}&pg=${pg}&limit=20&by=time`)).json();
    const list = (res.list || []).map(it => ({
        vod_id: String(it.vod_id),
        vod_name: it.vod_name,
        vod_pic: it.vod_pic || it.vod_pic_thumb,
        vod_remarks: it.vod_remarks || '',
    }));
    return { page: pg, pagecount: list.length >= 20 ? pg + 1 : pg, list };
}

export default {
    meta: { key: 'lmm', name: '[漫]路漫漫', type: 3 },
    api: async (fastify) => {
        fastify.post('/init', init);
        fastify.post('/home', home);
        fastify.post('/category', category);
        fastify.post('/detail', detail);
        fastify.post('/play', play);
        fastify.post('/search', search);
    },
};
