const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const { LEON_DOWNLOAD_WEB_PORT } = require('./server-image-source');

const open = promisify(execFile);
const serviceUrl = `http://127.0.0.1:${LEON_DOWNLOAD_WEB_PORT}/`;

function createDownloadWebLauncher(launcherPath) {
    let starting;

    async function isReady() {
        let response;
        try {
            response = await fetch(new URL('/healthz', serviceUrl), {
                signal: AbortSignal.timeout(500), redirect: 'manual'
            });
        } catch {
            return false;
        }
        if (response.ok && response.headers.get('X-LeonImage-Service') === 'downloads') return true;
        await response.body?.cancel();
        throw new Error(`本机端口 ${LEON_DOWNLOAD_WEB_PORT} 已被其他服务占用`);
    }

    async function start() {
        if (await isReady()) return;
        if (process.platform !== 'darwin') throw new Error('请在项目目录运行 npm run web');
        await open('/usr/bin/open', ['-g', '-a', '/System/Applications/Utilities/Terminal.app', launcherPath]);

        const deadline = Date.now() + 12_000;
        while (Date.now() < deadline) {
            if (await isReady()) return;
            await delay(200);
        }
        throw new Error('下载服务启动超时，请查看终端中的 LeonImage 启动信息');
    }

    return function ensureDownloadWebService() {
        if (!starting) {
            starting = start().finally(() => { starting = undefined; });
        }
        return starting;
    };
}

module.exports = { createDownloadWebLauncher, serviceUrl };
