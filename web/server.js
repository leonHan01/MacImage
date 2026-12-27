const { readFileSync } = require('node:fs');
const { createServer } = require('node:http');
const path = require('node:path');
const { LEON_API_BASE_URL, LEON_DOWNLOAD_WEB_PORT, SERVER_IMAGE_LOAD_LIMIT, fetchServerPictures } = require('../server-image-source');
const { createDownloads, readDownloadSettings } = require('./downloads');

const host = '127.0.0.1';
const port = Number(process.env.LEON_WEB_PORT || LEON_DOWNLOAD_WEB_PORT);
const mediaOrigin = new URL(LEON_API_BASE_URL);
mediaOrigin.port = '81';
const allowedImageOrigins = new Set([LEON_API_BASE_URL, mediaOrigin.origin]);
const downloads = createDownloads();
const assets = new Map([
    ['/', ['index.html', 'text/html; charset=utf-8']],
    ['/downloads.css', ['downloads.css', 'text/css; charset=utf-8']],
    ['/downloads.js', ['download-panel.js', 'text/javascript; charset=utf-8']]
].map(([route, [file, type]]) => [route, { type, body: readFileSync(path.join(__dirname, file)) }]));

function send(response, status, body, type = 'application/json; charset=utf-8') {
    response.writeHead(status, { 'Content-Type': type });
    response.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
}

function getPictureUrl(picture) {
    if (typeof picture?.imageUrl !== 'string') return null;
    try {
        const url = new URL(picture.imageUrl, mediaOrigin);
        return allowedImageOrigins.has(url.origin) && !url.username && !url.password ? url : null;
    } catch {
        return null;
    }
}

async function handleDownloads(request, response, signal) {
    if (request.method === 'GET') {
        const { directory, concurrency } = readDownloadSettings();
        return send(response, 200, { directory, concurrency, job: downloads.snapshot() });
    }
    if (request.headers.origin !== `http://${request.headers.host}` || request.headers['content-type'] !== 'application/json') {
        return send(response, 403, { error: '请从 LeonImage 网页发起下载' });
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > 1024) {
            response.setHeader('Connection', 'close');
            return send(response, 413, { error: '下载请求过大' });
        }
        chunks.push(chunk);
    }
    let count;
    try {
        count = JSON.parse(Buffer.concat(chunks).toString()).count;
    } catch {
        return send(response, 400, { error: '下载请求格式无效' });
    }
    if (!Number.isInteger(count) || count < 1 || count > SERVER_IMAGE_LOAD_LIMIT) {
        return send(response, 400, { error: `下载数量须为 1 到 ${SERVER_IMAGE_LOAD_LIMIT} 的整数` });
    }
    const activeJob = downloads.snapshot();
    if (activeJob && !activeJob.finishedAt) return send(response, 409, { job: activeJob });
    const pictures = await fetchServerPictures(count, { signal, redirect: 'error' });
    if (!pictures.length) return send(response, 404, { error: '服务端暂无可下载的图片' });
    const images = pictures.slice(0, count).map(picture => {
        const imageUrl = getPictureUrl(picture);
        const name = typeof picture?.fileName === 'string' && picture.fileName.trim()
            ? picture.fileName : path.posix.basename(imageUrl?.pathname || '') || '未命名图片';
        return { id: picture?.id, imageUrl, name };
    });
    const started = await downloads.start(images, readDownloadSettings());
    return send(response, started ? 202 : 409, { job: downloads.snapshot() });
}

const server = createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    response.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");

    const localPort = request.socket.localPort;
    if (![`${host}:${localPort}`, `localhost:${localPort}`].includes(request.headers.host)) {
        return send(response, 403, { error: '仅允许从本机打开此页面' });
    }
    const url = URL.parse(request.url, `http://${host}:${localPort}`);
    if (!url) return send(response, 400, { error: '请求地址无效' });
    if (request.method !== 'GET' && !(request.method === 'POST' && url.pathname === '/api/downloads')) {
        return send(response, 405, { error: '不支持此请求方法' });
    }
    if (url.pathname === '/healthz') {
        response.writeHead(204, { 'X-LeonImage-Service': 'downloads' });
        return response.end();
    }
    const asset = assets.get(url.pathname);
    if (asset) return send(response, 200, asset.body, asset.type);
    if (url.pathname !== '/api/downloads') return send(response, 404, { error: '页面不存在' });

    const abort = new AbortController();
    response.once('close', () => abort.abort());
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(20_000)]);
    try {
        await handleDownloads(request, response, signal);
    } catch (error) {
        if (response.destroyed) return;
        const reason = error.name === 'TimeoutError' ? '连接服务端超时' : error.message;
        send(response, 502, { error: `下载服务异常：${reason}` });
    }
});

server.listen(port, host, () => {
    console.log(`LeonImage 网页版：http://${host}:${server.address().port}`);
});
