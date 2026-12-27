const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { homedir } = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const { pipeline } = require('node:stream/promises');
const { mapWithConcurrency } = require('../async-utils');
const { createFileOperationUtils } = require('../file-operation-utils');
const { deleteServerPicture } = require('../server-image-source');
const { openImage } = require('./image-stream');

const profile = path.join(homedir(), 'Library', 'Application Support', 'macimage');
const { reserveAvailablePath } = createFileOperationUtils();

function readDownloadSettings(profilePath = profile) {
    const databasePath = path.join(profilePath, 'macimage.db');
    const settings = {};
    if (fs.statSync(databasePath, { throwIfNoEntry: false })) {
        const database = new DatabaseSync(databasePath, { readOnly: true });
        try {
            const rows = database.prepare('SELECT key, value FROM store_values WHERE key IN (?, ?)')
                .all('serverDownloadFolder', 'serverDownloadConcurrency');
            for (const { key, value } of rows) settings[key] = JSON.parse(value);
        } finally {
            database.close();
        }
    }

    const configured = Boolean(settings.serverDownloadFolder);
    if (configured && (typeof settings.serverDownloadFolder !== 'string' || !path.isAbsolute(settings.serverDownloadFolder))) {
        throw new Error('LeonImage 设置中的下载目录无效');
    }
    const concurrency = Number(settings.serverDownloadConcurrency);
    return {
        configured,
        directory: settings.serverDownloadFolder || path.join(profilePath, 'server-downloads'),
        concurrency: Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 10 ? concurrency : 5
    };
}

async function saveImage(image, directory, fetchImage) {
    if (!image.imageUrl) throw new Error('服务端图片地址无效');
    const { type, stream } = await fetchImage(image.imageUrl, AbortSignal.timeout(120_000));
    const tempPath = path.join(directory, `.${randomUUID()}.partial`);
    let destination;
    try {
        await pipeline(stream, fs.createWriteStream(tempPath, { flags: 'wx', mode: 0o600 }));
        const extension = type === 'image/jpeg' ? '.jpg' : `.${type.split('/')[1]}`;
        const fileName = path.basename(image.name).replace(/[\\:*?"<>|\x00-\x1f]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '');
        const stem = Array.from(path.parse(fileName).name).slice(0, 60).join('') || 'image';
        destination = await reserveAvailablePath(path.join(directory, `${stem}${extension}`),
            index => path.join(directory, `${stem}-${index}${extension}`));
        await fs.promises.rename(tempPath, destination);
    } catch (error) {
        if (destination) await fs.promises.unlink(destination).catch(() => {});
        throw error;
    } finally {
        await fs.promises.unlink(tempPath).catch(() => {});
    }
}

function createDownloads(fetchImage = openImage) {
    let job = null;

    function snapshot() {
        return job && { ...job, elapsed: Math.floor(((job.finishedAt || Date.now()) - job.startedAt) / 1000) };
    }

    async function start(images, { directory, configured, concurrency }) {
        if (!configured) await fs.promises.mkdir(directory, { recursive: true });
        const stats = await fs.promises.stat(directory).catch(error => {
            if (error.code === 'ENOENT') throw new Error(`下载目录不可用：${directory}。请确认硬盘已连接。`);
            throw error;
        });
        if (!stats.isDirectory()) throw new Error(`下载位置不是目录：${directory}`);
        await fs.promises.access(directory, fs.constants.W_OK);
        if (job && !job.finishedAt) return false;

        const current = job = {
            total: images.length, active: [], saved: 0, errors: [], deleted: 0, deletionErrors: [],
            directory, startedAt: Date.now(), finishedAt: null
        };
        void mapWithConcurrency(images, concurrency, async (image, index) => {
            current.active.push({ index, name: image.name });
            try {
                await saveImage(image, directory, fetchImage);
                current.saved++;
                const { deleted, deletionError } = await deleteServerPicture(image.id);
                if (deleted) current.deleted++;
                else current.deletionErrors.push({ name: image.name, id: image.id, reason: deletionError });
            } catch (error) {
                current.errors.push({ name: image.name, reason: error.message });
            } finally {
                current.active.splice(current.active.findIndex(item => item.index === index), 1);
            }
        }).then(() => { current.finishedAt = Date.now(); });
        return true;
    }

    return { snapshot, start };
}

module.exports = { createDownloads, readDownloadSettings };
