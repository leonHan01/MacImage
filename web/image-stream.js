const { Readable } = require('node:stream');

function imageType(header) {
    if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) return 'image/jpeg';
    if (header.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
    if (['GIF87a', 'GIF89a'].includes(header.toString('ascii', 0, 6))) return 'image/gif';
    if (header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
    if (header.toString('ascii', 0, 2) === 'BM') return 'image/bmp';
    if (['49492a00', '4d4d002a'].includes(header.subarray(0, 4).toString('hex'))) return 'image/tiff';
    if (header.toString('ascii', 4, 8) === 'ftyp') {
        const brand = header.toString('ascii', 8, 12);
        if (['avif', 'avis'].includes(brand)) return 'image/avif';
        if (['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'].includes(brand)) return 'image/heic';
    }
    return null;
}

async function openImage(url, signal) {
    const upstream = await fetch(url, { signal, redirect: 'error' });
    if (!upstream.ok || upstream.status === 206 || !upstream.body) {
        await upstream.body?.cancel();
        throw new Error(`图片请求失败（HTTP ${upstream.status}）`);
    }
    const stream = Readable.fromWeb(upstream.body);
    const iterator = stream[Symbol.asyncIterator]();
    const chunks = [];
    let headerLength = 0;
    while (headerLength < 16) {
        const { value, done } = await iterator.next();
        if (done) break;
        chunks.push(value);
        headerLength += value.length;
    }
    const type = imageType(Buffer.concat(chunks, Math.min(headerLength, 16)));
    if (!type) {
        stream.destroy();
        throw new Error('服务端返回的内容无法识别为图片');
    }

    async function* prependHeader() {
        try {
            yield* chunks;
            yield* iterator;
        } finally {
            stream.destroy();
        }
    }
    return { type, stream: Readable.from(prependHeader()) };
}

module.exports = { openImage };
