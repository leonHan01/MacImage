const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { create, pageSizes } = require('../waterfall-session');
const registerHandlers = require('../main-ipc-file-operations');
const { createImageFileOperations } = require('../image-file-operations');
const { createFileOperationUtils } = require('../file-operation-utils');
const { mapWithConcurrency } = require('../async-utils');

async function reviewFixture(t, pageSize, autoOrganize = true, beforeTrash = async () => {}) {
    const root = await fs.promises.mkdtemp('/private/tmp/macimage-retained-rounds-');
    t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
    const source = path.join(root, 'source');
    const target = path.join(root, 'target');
    const trash = path.join(root, 'native-trash-fixture');
    await Promise.all([source, target, trash].map(dir => fs.promises.mkdir(dir)));
    const handlers = {};
    const trashCalls = [];
    const blocked = new Set();
    const preferences = { autoOrganize };
    const services = registerHandlers({
        ipcMain: { handle: (name, handler) => { handlers[name] = handler; } }, path,
        readAutoOrganizeEnabled: () => preferences.autoOrganize,
        writeAutoOrganizeEnabled: enabled => { preferences.autoOrganize = enabled; },
        store: { get: () => { throw new Error('Fixed trash folder must not be used'); } },
        imageFileOperations: createImageFileOperations({
            fsp: fs.promises, path, fileOperations: createFileOperationUtils(), mapWithConcurrency,
            trashItem: async file => {
                trashCalls.push(file);
                await beforeTrash(file);
                if (blocked.has(file)) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
                await fs.promises.rename(file, path.join(trash, path.basename(file)));
            }
        })
    });
    const newSession = size => create({
        pageSize: size,
        autoOrganizeEnabled: preferences.autoOrganize,
        processPage: page => handlers['process-waterfall-page']({}, page),
        restorePendingPage: id => handlers['restore-waterfall-pending-page']({}, id)
    });
    const makePage = async (round, size = pageSize) => {
        const images = Array.from({ length: size }, (_, index) => ({
            path: path.join(source, `round-${round}-${index}.jpg`), name: `round-${round}-${index}.jpg`, size: 5
        }));
        await Promise.all(images.map(image => fs.promises.writeFile(image.path, 'image')));
        return images;
    };
    const session = newSession(pageSize);
    const setAutoOrganize = async enabled => {
        const result = await handlers['set-waterfall-auto-organize']({}, enabled);
        assert.equal(result.success, true);
        session.setAutoOrganizeEnabled(result.enabled);
    };
    return { source, target, trash, handlers, services, trashCalls, blocked, makePage, newSession, session, preferences, setAutoOrganize };
}

for (const pageSize of pageSizes) {
    test(`${pageSize}-card browsing with auto organize off preserves every original on expiry and quit`, async t => {
        const review = await reviewFixture(t, pageSize);
        await review.setAutoOrganize(false);
        const pages = [];
        for (let round = 0; round < 7; round++) {
            const images = await review.makePage(round);
            pages.push(images);
            review.session.score(images[0].path, 3);
            const result = await review.session.advance(images, { currentFolder: review.source });
            assert.equal(result.success, true);
            assert.deepEqual(result.operations, []);
            assert.deepEqual(result.processedPaths, images.map(image => image.path));
        }
        assert.equal(review.session.snapshot().restorablePageCount, 5);
        assert.equal(review.session.snapshot().pendingActionImages.length, 0);
        const previous = await review.session.restore([]);
        assert.deepEqual(previous.restoredImages, pages[6]);
        assert.equal(review.session.snapshot(pages[6]).scores.get(pages[6][0].path), 3);
        await review.services.flushPendingWaterfallCleanup();
        assert.equal(pages.flat().every(image => fs.existsSync(image.path)), true);
        assert.deepEqual(review.trashCalls, []);
        assert.deepEqual(await fs.promises.readdir(review.target), []);
        assert.equal(review.preferences.autoOrganize, false);
        assert.equal(review.newSession(pageSize).snapshot().autoOrganizeEnabled, false);
    });
}

test('turning off cancels queued file actions and turning back on does not revive earlier rounds', async t => {
    const review = await reviewFixture(t, 2);
    const cancelled = await review.makePage(0);
    review.session.score(cancelled[0].path, 2);
    await review.session.advance(cancelled, { targetFolder: review.target });
    assert.equal(review.session.snapshot().pendingActionImages.length, 2);
    await review.setAutoOrganize(false);
    assert.equal(review.session.snapshot().pendingActionImages.length, 0);
    const browsed = await review.makePage(100);
    review.session.score(browsed[0].path, 3);
    await review.session.advance(browsed);
    await review.setAutoOrganize(true);
    assert.equal(review.session.snapshot().pendingActionImages.length, 0);
    const laterPages = [];
    for (let round = 1; round <= 6; round++) {
        const images = await review.makePage(round);
        laterPages.push(images);
        review.session.score(images[0].path, 1);
        await review.session.advance(images, { targetFolder: review.target });
    }
    await review.services.flushPendingWaterfallCleanup();
    assert.equal([...cancelled, ...browsed].every(image => fs.existsSync(image.path)), true);
    for (const [rated, unrated] of laterPages) {
        assert.equal(fs.existsSync(path.join(review.target, rated.name)), true);
        assert.equal(fs.existsSync(path.join(review.trash, unrated.name)), true);
    }
});

test('main process blocks direct file actions when the saved preference is off', async t => {
    const review = await reviewFixture(t, 2, false);
    const images = await review.makePage(0);
    const result = await review.handlers['process-waterfall-page']({}, {
        ratedImages: [{ path: images[0].path, score: 2 }],
        unratedPaths: [images[1].path], autoOrganize: true
    });
    assert.equal(result.success, true);
    assert.deepEqual(result.moved, []);
    assert.deepEqual(result.deleted, []);
    assert.equal(images.every(image => fs.existsSync(image.path)), true);
    assert.deepEqual(review.trashCalls, []);
});

test('disabling waits for an active file operation and stops every later cleanup', async () => {
    const handlers = {};
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const trashed = [];
    const services = registerHandlers({
        ipcMain: { handle: (name, handler) => { handlers[name] = handler; } }, path,
        imageFileOperations: {
            moveMany: async () => ({ moved: [], failures: [] }),
            trashSystemMany: async paths => {
                trashed.push(...paths);
                await gate;
                return { deleted: paths.map(originalPath => ({ originalPath })), failures: [] };
            }
        }
    });
    for (let index = 0; index < 5; index++) {
        await handlers['process-waterfall-page']({}, { retainPage: true, unratedPaths: [`/photos/${index}.jpg`] });
    }
    const pending = handlers['process-waterfall-page']({}, { retainPage: true, unratedPaths: ['/photos/5.jpg'] });
    await new Promise(resolve => setImmediate(resolve));
    let modeChanged = false;
    const changing = handlers['set-waterfall-auto-organize']({}, false).then(result => {
        modeChanged = true;
        return result;
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(modeChanged, false);
    release();
    await pending;
    assert.equal((await changing).success, true);
    await services.flushPendingWaterfallCleanup();
    assert.deepEqual(trashed, ['/photos/0.jpg']);
});

for (const pageSize of pageSizes) {
    test(`${pageSize}-card review restores five complete rounds including rated images`, async t => {
        const review = await reviewFixture(t, pageSize);
        const pages = [];
        const ratings = new Map();
        for (let round = 0; round < 7; round++) {
            const images = await review.makePage(round);
            pages.push(images);
            images.forEach((image, index) => {
                if (round === 3 || index % 2 === 0) {
                    ratings.set(image.path, 2);
                    review.session.score(image.path, 2);
                }
            });
            await review.session.advance(images, { currentFolder: review.source, targetFolder: review.target });
            if (round < 5) {
                assert.deepEqual(review.trashCalls, []);
                assert.deepEqual(await fs.promises.readdir(review.target), []);
                assert.equal(images.every(image => fs.existsSync(image.path)), true);
            }
        }
        assert.equal(review.session.snapshot().restorablePageCount, 5);
        assert.equal(review.session.snapshot().processedCount, pageSize * 7);
        assert.equal((await review.handlers['get-waterfall-pending-pages']()).length, 5);
        const trashCount = review.trashCalls.length;
        let visible = [];
        for (let round = 6; round >= 2; round--) {
            const result = await review.session.restore(visible);
            assert.equal(result.success, true);
            assert.deepEqual(result.restoredImages.map(image => image.path), pages[round].map(image => image.path));
            visible = [...result.restoredImages, ...visible];
            const view = review.session.snapshot(visible);
            assert.deepEqual(view.pageImages.map(image => image.path), pages[round].map(image => image.path));
            for (const image of view.pageImages) {
                assert.equal(fs.existsSync(image.path), true);
                assert.equal(view.scores.get(image.path), ratings.get(image.path));
            }
        }
        assert.equal(review.session.snapshot().restorablePageCount, 0);
        assert.equal(review.session.snapshot().processedCount, pageSize * 2);
        assert.equal((await review.session.restore(visible)).success, false);
        assert.deepEqual(await review.handlers['get-waterfall-pending-pages'](), []);
        await review.services.flushPendingWaterfallCleanup();
        assert.equal(review.trashCalls.length, trashCount);
        assert.equal(visible.every(image => fs.existsSync(image.path)), true);
    });
}

test('reloading restores retained ratings and each round uses its original layout', async t => {
    const review = await reviewFixture(t, 2);
    const first = await review.makePage(0, 2);
    const second = await review.makePage(1, 3);
    review.session.score(first[1].path, 3);
    await review.session.advance(first, { targetFolder: review.target });
    review.session.setPageSize(3);
    second.forEach(image => review.session.score(image.path, 1));
    await review.session.advance(second, { targetFolder: review.target });
    const reopened = review.newSession(10);
    reopened.reset({ images: [...first, ...second], pendingPages: await review.handlers['get-waterfall-pending-pages']() });
    assert.equal(reopened.snapshot().restorablePageCount, 2);
    await reopened.restore([]);
    assert.equal(reopened.snapshot(second).pageSize, 3);
    assert.equal(reopened.snapshot(second).scores.get(second[1].path), 1);
    await reopened.restore(second);
    assert.equal(reopened.snapshot([...first, ...second]).pageSize, 2);
    assert.deepEqual(reopened.snapshot([...first, ...second]).pageImages.map(image => image.path), first.map(image => image.path));
    assert.equal(reopened.snapshot(first).scores.get(first[1].path), 3);
    assert.deepEqual(review.trashCalls, []);
});

test('returning and changing ratings replaces the retained round before committing each file once', async t => {
    const review = await reviewFixture(t, 2);
    const images = await review.makePage(0);
    review.session.score(images[0].path, 1);
    await review.session.advance(images, { targetFolder: review.target });
    await review.session.restore([]);
    review.session.score(images[0].path, 1);
    review.session.score(images[1].path, 3);
    await review.session.advance(images, { targetFolder: review.target });
    const retained = await review.handlers['get-waterfall-pending-pages']();
    assert.equal(retained.length, 1);
    assert.deepEqual(retained[0].ratedImages, [{ path: images[1].path, score: 3 }]);
    const committed = await review.services.flushPendingWaterfallCleanup();
    assert.equal(committed.moved.length, 1);
    assert.equal(committed.moved[0].originalPath, images[1].path);
    assert.equal(committed.moved[0].score, 3);
    assert.deepEqual(review.trashCalls, [images[0].path]);
    assert.deepEqual(await fs.promises.readdir(review.source), []);
});

test('ten missing sources leave both queues without trash, undo or retries', async t => {
    const review = await reviewFixture(t, 10);
    const oldest = await review.makePage(0);
    await review.session.advance(oldest);
    await Promise.all(oldest.map(image => fs.promises.unlink(image.path)));
    for (let round = 1; round <= 5; round++) {
        const result = await review.session.advance(await review.makePage(round));
        assert.equal(result.failureCount, 0);
        assert.deepEqual(result.operations, []);
    }
    assert.deepEqual(review.trashCalls, []);
    assert.equal(review.session.snapshot().deletedCount, 0);
    assert.equal(review.session.snapshot().restorablePageCount, 5);
    assert.equal((await review.handlers['get-waterfall-pending-pages']()).length, 5);
    await fs.promises.writeFile(oldest[0].path, 'replacement');
    await review.session.advance(await review.makePage(6));
    assert.equal(review.trashCalls.length, 10);
    assert.equal(await fs.promises.readFile(oldest[0].path, 'utf8'), 'replacement');
});

test('mixed cleanup drops missing rated and unrated paths but keeps actual failures for retry', async t => {
    const review = await reviewFixture(t, 3);
    const images = await review.makePage(0);
    review.session.score(images[0].path, 3);
    review.blocked.add(images[2].path);
    await review.session.advance(images, { targetFolder: review.target });
    await fs.promises.unlink(images[0].path);
    await fs.promises.unlink(images[1].path);
    for (let round = 1; round <= 5; round++) await review.session.advance(await review.makePage(round));
    const [first] = await review.handlers['get-waterfall-pending-pages']();
    assert.deepEqual(first.paths, [images[2].path]);
    assert.deepEqual(first.ratedImages, []);
    const view = review.session.snapshot();
    assert.deepEqual(view.failureDetails.map(item => item.code), ['EACCES']);
    assert.equal(view.pendingActionImages.length, 16);
    assert.equal(view.movedCount + view.deletedCount, 0);
    review.blocked.clear();
    const cleanup = await review.services.flushPendingWaterfallCleanup();
    assert.deepEqual(cleanup.failures, []);
    assert.equal(cleanup.deleted.length, 16);
});

test('quit rechecks a native trash error without a code and keeps errors for existing files', async t => {
    const review = await reviewFixture(t, 2, true, async file => {
        if (file.endsWith('-0.jpg')) await fs.promises.unlink(file);
        throw new Error('The file doesn’t exist.');
    });
    const images = await review.makePage(0);
    await review.session.advance(images);
    const cleanup = await review.services.flushPendingWaterfallCleanup();
    assert.deepEqual(cleanup.failures.map(item => item.path), [images[1].path]);
    assert.deepEqual(cleanup.deleted, []);
});

test('an unavailable source folder is not treated as missing individual photos', async t => {
    const review = await reviewFixture(t, 2);
    const images = await review.makePage(0);
    await review.session.advance(images);
    await fs.promises.rename(review.source, review.source + '-offline');
    const cleanup = await review.services.flushPendingWaterfallCleanup();
    assert.deepEqual(cleanup.failures.map(item => item.path), images.map(item => item.path));
});

test('failed older cleanup keeps its remaining image and all five latest rounds recoverable', async t => {
    const review = await reviewFixture(t, 2);
    const oldest = await review.makePage(0);
    review.blocked.add(oldest[1].path);
    await review.session.advance(oldest);
    for (let round = 1; round <= 5; round++) await review.session.advance(await review.makePage(round));
    const saved = await review.handlers['get-waterfall-pending-pages']();
    assert.equal(saved.length, 6);
    assert.deepEqual(saved[0].paths, [oldest[1].path]);
    assert.equal(review.session.snapshot().pendingImages.length, 11);
    assert.equal(review.session.snapshot().failureDetails[0].code, 'EACCES');
    let visible = [];
    for (let index = 0; index < 5; index++) {
        const result = await review.session.restore(visible);
        assert.equal(result.restoredImages.length, 2);
        visible = [...result.restoredImages, ...visible];
    }
    const blockedPage = await review.session.restore(visible);
    assert.deepEqual(blockedPage.restoredImages.map(image => image.path), [oldest[1].path]);
    assert.equal(fs.existsSync(oldest[1].path), true);
    assert.equal(fs.existsSync(oldest[0].path), false);
});

test('quit waits for the active retained round and commits its rated and unrated files once', async t => {
    let releaseMove;
    const gate = new Promise(resolve => { releaseMove = resolve; });
    t.after(() => releaseMove());
    const handlers = {};
    const trashCalls = [];
    const services = registerHandlers({
        ipcMain: { handle: (name, handler) => { handlers[name] = handler; } }, path,
        imageFileOperations: {
            moveMany: async paths => {
                await gate;
                return { moved: paths.map(originalPath => ({ originalPath, targetPath: '/target/rated.jpg' })), failures: [] };
            },
            trashSystemMany: async paths => {
                trashCalls.push(...paths);
                return { deleted: paths.map(originalPath => ({ originalPath, systemTrash: true })), failures: [] };
            }
        }
    });
    const processing = handlers['process-waterfall-page']({}, {
        ratedImages: [{ path: '/photos/rated.jpg', score: 1 }], unratedPaths: ['/photos/unrated.jpg'],
        targetFolder: '/target', retainPage: true, pageSize: 2
    });
    let quitReady = false;
    const quitting = services.flushPendingWaterfallCleanup().then(result => { quitReady = true; return result; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(quitReady, false);
    assert.deepEqual(trashCalls, []);
    releaseMove();
    assert.equal((await processing).pending.length, 2);
    const committed = await quitting;
    assert.equal(committed.moved.length, 1);
    assert.equal(committed.deleted.length, 1);
    assert.deepEqual(trashCalls, ['/photos/unrated.jpg']);
    assert.deepEqual(await handlers['get-waterfall-pending-pages'](), []);
});
