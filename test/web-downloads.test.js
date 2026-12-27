const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { Readable } = require('node:stream');
const { setTimeout } = require('node:timers/promises');
const { test } = require('node:test');
const { createDownloads, readDownloadSettings } = require('../web/downloads');
const { LEON_API_BASE_URL } = require('../server-image-source');

test('web downloads use the app directory, keep existing images, and clean up failed transfers', { timeout: 4000 }, async t => {
    const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'leonimage-downloads-'));
    t.after(() => fs.rm(profile, { recursive: true, force: true }));
    const directory = path.join(profile, 'down');
    await fs.mkdir(directory);
    await fs.writeFile(path.join(directory, 'photo.jpg'), 'existing image');
    const database = new DatabaseSync(path.join(profile, 'macimage.db'));
    database.exec('CREATE TABLE store_values (key TEXT PRIMARY KEY, value TEXT)');
    const insert = database.prepare('INSERT INTO store_values VALUES (?, ?)');
    insert.run('serverDownloadFolder', JSON.stringify(directory));
    insert.run('serverDownloadConcurrency', '2');
    database.close();

    const settings = readDownloadSettings(profile);
    assert.deepEqual(settings, { directory, concurrency: 2, configured: true });
    const downloads = createDownloads(async imageUrl => {
        async function* transfer() {
            yield Buffer.from(imageUrl.pathname);
            if (imageUrl.pathname === '/broken') throw new Error('connection dropped');
        }
        return { type: 'image/jpeg', stream: Readable.from(transfer()) };
    });
    const deleteRequests = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        deleteRequests.push({ url, method: options.method, body: JSON.parse(options.body) });
        return new Response(null, { status: 204 });
    });
    const images = ['/first', '/second', '/broken'].map((name, index) => ({
        id: index + 1, name: 'photo.jpg', imageUrl: new URL(name, 'http://example.test')
    }));

    assert.equal(await downloads.start(images, settings), true);
    while (!downloads.snapshot().finishedAt) await setTimeout(15);
    const result = downloads.snapshot();
    assert.equal(result.directory, directory);
    assert.equal(result.saved, 2);
    assert.equal(result.deleted, 2);
    assert.deepEqual(result.deletionErrors, []);
    assert.deepEqual(deleteRequests.sort((a, b) => a.body.pictureIds[0] - b.body.pictureIds[0]),
        [1, 2].map(id => ({
            url: `${LEON_API_BASE_URL}/api/leon/pictures`, method: 'DELETE', body: { pictureIds: [id] }
        })));
    assert.deepEqual(result.errors, [{ name: 'photo.jpg', reason: 'connection dropped' }]);
    assert.deepEqual((await fs.readdir(directory)).sort(), ['photo-1.jpg', 'photo-2.jpg', 'photo.jpg']);
    assert.equal(await fs.readFile(path.join(directory, 'photo.jpg'), 'utf8'), 'existing image');
    const saved = await Promise.all(['photo-1.jpg', 'photo-2.jpg'].map(name => fs.readFile(path.join(directory, name), 'utf8')));
    assert.deepEqual(saved.sort(), ['/first', '/second']);
});

test('web downloads wait for deletion after saving and keep files when deletion fails', { timeout: 4000 }, async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'leonimage-delete-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const downloads = createDownloads();
    const jpeg = Buffer.from('ffd8ff01020304ffd9', 'hex');
    const images = [11, 12, 13, 14, undefined].map(id => ({
        id, name: `${id ?? 'missing-id'}.jpg`, imageUrl: new URL(`http://example.test/${id ?? 'missing-id'}`)
    }));
    const rename = fs.rename;
    t.mock.method(fs, 'rename', async (source, destination) => {
        if (path.basename(destination) === '14.jpg') throw new Error('rename failed');
        return rename(source, destination);
    });
    const deletedIds = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        if (options.method !== 'DELETE') return new Response(jpeg, { status: url.pathname === '/13' ? 206 : 200 });
        const [id] = JSON.parse(options.body).pictureIds;
        assert.deepEqual(await fs.readFile(path.join(directory, `${id}.jpg`)), jpeg);
        deletedIds.push(id);
        if (id === 11) return new Response(null, { status: 503 });
        throw new Error('offline');
    });

    await downloads.start(images, { directory, configured: true, concurrency: 1 });
    while (!downloads.snapshot().finishedAt) await setTimeout(15);
    const job = downloads.snapshot();
    assert.deepEqual(deletedIds, [11, 12]);
    assert.equal(job.saved, 3);
    assert.equal(job.deleted, 0);
    assert.deepEqual(job.errors, [
        { name: '13.jpg', reason: '图片请求失败（HTTP 206）' },
        { name: '14.jpg', reason: 'rename failed' }
    ]);
    assert.deepEqual(job.deletionErrors, [
        { id: 11, name: '11.jpg', reason: '服务端删除请求失败（HTTP 503）' },
        { id: 12, name: '12.jpg', reason: 'offline' },
        { id: undefined, name: 'missing-id.jpg', reason: '图片 ID 无效，已跳过服务端删除' }
    ]);
    assert.deepEqual((await fs.readdir(directory)).sort(), ['11.jpg', '12.jpg', 'missing-id.jpg']);
});
