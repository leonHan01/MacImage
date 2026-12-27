function registerFileOperationHandlers({
    ipcMain, path, imageFileOperations, fsp = require('node:fs/promises'),
    readAutoOrganizeEnabled = () => true,
    writeAutoOrganizeEnabled = () => {}
}) {
    const retainedPageLimit = 5;
    const retainedPages = [];
    let nextPageId = 1;
    let pageQueue = Promise.resolve();
    let isQuitting = false;
    let autoOrganizeEnabled = readAutoOrganizeEnabled() !== false;
    const activeWaterfallPageProcesses = new Set();

    function runPageTask(task) {
        const operation = pageQueue.then(task, task);
        pageQueue = operation.catch(() => {});
        return operation;
    }

    ipcMain.handle('get-waterfall-auto-organize', () => runPageTask(async () => autoOrganizeEnabled));

    ipcMain.handle('set-waterfall-auto-organize', (event, enabled) => {
        if (typeof enabled !== 'boolean') return { success: false, error: '无效的自动整理设置' };
        if (isQuitting) return { success: false, error: '应用正在退出，无法切换自动整理' };
        return runPageTask(async () => {
            try {
                await writeAutoOrganizeEnabled(enabled);
                autoOrganizeEnabled = enabled;
                if (!enabled) retainedPages.forEach(page => { page.autoOrganize = false; });
                return { success: true, enabled };
            } catch (error) {
                return { success: false, error: error.message || String(error) };
            }
        });
    });

    ipcMain.handle('migrate-images', async (event, filePaths, targetFolder) => {
        try {
            const result = await imageFileOperations.moveMany(filePaths, targetFolder);
            return {
                success: true,
                movedCount: result.moved.length,
                skippedCount: result.failures.length,
                errors: result.failures.map(({ file, error }) => ({ file, error })),
                moved: result.moved,
                totalFound: result.moved.length + result.failures.length
            };
        } catch (error) {
            console.error('Error migrating images:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('move-tagged-image-to-target', async (event, sourcePath, targetFolder) => {
        try {
            return await imageFileOperations.moveOne(sourcePath, targetFolder);
        } catch (error) {
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('process-waterfall-page', (event, page) => {
        if (isQuitting) {
            return { success: false, error: '应用正在退出，无法继续翻页' };
        }

        const operation = runPageTask(() => processWaterfallPage(page));
        activeWaterfallPageProcesses.add(operation);
        void operation.then(
            () => activeWaterfallPageProcesses.delete(operation),
            () => activeWaterfallPageProcesses.delete(operation)
        );
        return operation;
    });

    async function processWaterfallPage(page) {
        const ratedByPath = getRatedImages(page?.ratedImages);
        const unratedPaths = getUnratedPaths(page?.unratedPaths, ratedByPath);
        const ratedPaths = [...ratedByPath.keys()];
        const targetFolder = typeof page?.targetFolder === 'string' ? page.targetFolder : '';
        const organizePage = autoOrganizeEnabled && page?.autoOrganize !== false;
        const validationError = organizePage && validateWaterfallFolders({
            ratedPaths,
            targetFolder,
            path
        });
        if (validationError) return { success: false, error: validationError };

        if (page?.retainPage === true) {
            const sourcePaths = new Set([...ratedPaths, ...unratedPaths]);
            const retainedPage = {
                id: `waterfall-page-${nextPageId++}`,
                paths: [...new Set([
                    ...(Array.isArray(page.imagePaths) ? page.imagePaths : []), ...sourcePaths
                ])].filter(imagePath => sourcePaths.has(imagePath)),
                ratedImages: [...ratedByPath].map(([imagePath, score]) => ({ path: imagePath, score })),
                unratedPaths,
                targetFolder,
                pageSize: page.pageSize,
                autoOrganize: organizePage
            };
            if (retainedPage.paths.length > 0) retainedPages.push(retainedPage);
            const result = {
                success: true, moved: [], deleted: [], failures: [],
                pending: retainedPage.paths.map(originalPath => ({ originalPath })),
                pendingBatchId: retainedPage.paths.length > 0 ? retainedPage.id : null,
                releasedBatchIds: [], skippedPaths: [],
                autoOrganize: organizePage
            };
            while (retainedPages.length > retainedPageLimit) {
                const oldestPage = retainedPages.shift();
                const committed = await commitPage(oldestPage);
                result.moved.push(...committed.moved);
                result.deleted.push(...committed.deleted);
                result.skippedPaths.push(...(committed.skippedPaths || []));
                result.failures.push(...committed.failures);
                result.success = result.success && committed.success;
                const completed = new Set([
                    ...committed.moved.map(item => item.originalPath),
                    ...committed.deleted.map(item => item.originalPath),
                    ...(committed.skippedPaths || []),
                    ...(committed.preservedPaths || [])
                ]);
                const remaining = oldestPage.paths.filter(imagePath => !completed.has(imagePath));
                if (remaining.length > 0) {
                    const remainingSet = new Set(remaining);
                    retainedPages.unshift({
                        ...oldestPage, paths: remaining,
                        ratedImages: oldestPage.ratedImages.filter(item => remainingSet.has(item.path)),
                        unratedPaths: oldestPage.unratedPaths.filter(imagePath => remainingSet.has(imagePath))
                    });
                    break;
                }
                result.releasedBatchIds.push(oldestPage.id);
            }
            return result;
        }

        if (!organizePage) return preservePage([...ratedPaths, ...unratedPaths]);
        return performPageOperations(ratedByPath, unratedPaths, targetFolder);
    }

    async function performPageOperations(ratedByPath, unratedPaths, targetFolder) {
        const ratedPaths = [...ratedByPath.keys()];
        const result = { moved: [], deleted: [], failures: [] };
        let action = 'move';
        try {
            const moveResult = await imageFileOperations.moveMany(ratedPaths, targetFolder);
            result.moved.push(...moveResult.moved.map(item => ({
                ...item,
                score: ratedByPath.get(item.originalPath)
            })));
            result.failures.push(...moveResult.failures.map(failure => ({
                ...failure,
                action: 'move'
            })));

            action = 'delete';
            const trashResult = await imageFileOperations.trashSystemMany(unratedPaths);
            result.deleted.push(...trashResult.deleted);
            result.failures.push(...trashResult.failures);
            return { success: true, ...result };
        } catch (error) {
            console.error('Error processing waterfall page:', error);
            const failedPaths = action === 'move' ? ratedPaths : unratedPaths;
            result.failures.push(...failedPaths.map(sourcePath => ({
                path: sourcePath,
                fileName: path.basename(sourcePath),
                action,
                targetPath: action === 'move' ? targetFolder : '',
                error: error.message || String(error),
                code: error.code || '',
                syscall: error.syscall || ''
            })));
            return { success: false, error: error.message, ...result };
        }
    }

    async function isMissingSource(sourcePath) {
        try {
            await fsp.lstat(sourcePath);
            return false;
        } catch (error) {
            if (error.code !== 'ENOENT') return false;
            // A disconnected volume can also return ENOENT for every file on it.
            const parent = await fsp.stat(path.dirname(sourcePath)).catch(() => null);
            return parent?.isDirectory() === true;
        }
    }

    async function commitPage(page) {
        if (!autoOrganizeEnabled || page.autoOrganize === false) return preservePage(page.paths);
        const missing = await Promise.all(page.paths.map(isMissingSource));
        const skipped = new Set(page.paths.filter((_, index) => missing[index]));
        const rated = page.ratedImages.filter(item => !skipped.has(item.path));
        const unrated = page.unratedPaths.filter(sourcePath => !skipped.has(sourcePath));
        const result = await performPageOperations(getRatedImages(rated), unrated, page.targetFolder);

        // Files can disappear during the operation. Electron's trash errors may lack a code.
        for (const failure of result.failures) {
            if ((!failure.code || failure.code === 'ENOENT') && await isMissingSource(failure.path)) {
                skipped.add(failure.path);
            }
        }
        return {
            ...result, skippedPaths: [...skipped],
            failures: result.failures.filter(failure => !skipped.has(failure.path))
        };
    }

    function preservePage(paths) {
        return { success: true, moved: [], deleted: [], failures: [], preservedPaths: [...paths] };
    }

    ipcMain.handle('restore-waterfall-pending-page', (event, pageId) => {
        if (isQuitting) return { success: false, error: '应用正在退出，无法返回上一页' };
        return runPageTask(async () => {
            const index = retainedPages.findIndex(page => page.id === pageId);
            if (index < 0) return { success: false, error: '这一轮已提交整理，无法返回' };
            const [page] = retainedPages.splice(index, 1);
            return {
                success: true, paths: [...page.paths],
                ratedImages: page.ratedImages.map(item => ({ ...item })), pageSize: page.pageSize,
                autoOrganize: page.autoOrganize
            };
        });
    });

    ipcMain.handle('get-waterfall-pending-pages', async () => {
        await Promise.allSettled([...activeWaterfallPageProcesses]);
        return runPageTask(async () => retainedPages.map(page => ({
            id: page.id, paths: [...page.paths],
            ratedImages: page.ratedImages.map(item => ({ ...item })), pageSize: page.pageSize,
            autoOrganize: page.autoOrganize
        })));
    });

    async function waitForWaterfallOperations() {
        isQuitting = true;
        await Promise.allSettled([...activeWaterfallPageProcesses]);
    }

    async function flushPendingWaterfallCleanup() {
        await waitForWaterfallOperations();
        return runPageTask(async () => {
            const result = { moved: [], deleted: [], failures: [] };
            while (retainedPages.length > 0) {
                const committed = await commitPage(retainedPages.shift());
                result.moved.push(...committed.moved);
                result.deleted.push(...committed.deleted);
                result.failures.push(...committed.failures);
            }
            return result;
        });
    }

    return { waitForWaterfallOperations, flushPendingWaterfallCleanup };
}

function getRatedImages(ratedImages) {
    const ratedByPath = new Map();
    (Array.isArray(ratedImages) ? ratedImages : []).forEach((item) => {
        if (!item || typeof item.path !== 'string') return;
        const score = Number(item.score);
        if ([1, 2, 3].includes(score)) ratedByPath.set(item.path, score);
    });
    return ratedByPath;
}

function getUnratedPaths(unratedPaths, ratedByPath) {
    return [...new Set((Array.isArray(unratedPaths) ? unratedPaths : [])
        .filter(imagePath => typeof imagePath === 'string' && !ratedByPath.has(imagePath)))];
}

function validateWaterfallFolders({ ratedPaths, targetFolder, path }) {
    if (ratedPaths.length > 0 && !targetFolder) return '请先选择目标文件夹';

    if (ratedPaths.some(sourcePath => path.resolve(path.dirname(sourcePath)) === path.resolve(targetFolder))) {
        return '目标文件夹不能与当前评分文件夹相同';
    }
    return '';
}

module.exports = registerFileOperationHandlers;
