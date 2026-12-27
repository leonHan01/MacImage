const downloadButton = document.querySelector('#download-button');
const downloadForm = document.querySelector('#download-form');
const downloadCount = document.querySelector('#count');
const downloadDestination = document.querySelector('#download-destination');
const downloadReport = document.querySelector('#download-report');
const downloadNotice = document.querySelector('#download-notice');
const downloadErrors = document.querySelector('#download-errors');
const downloadErrorList = document.querySelector('#download-error-list');
const downloadFields = Object.fromEntries(['state', 'percent', 'progress', 'detail', 'waiting', 'saved', 'failed']
    .map(name => [name, document.querySelector(`#download-${name}`)]));

let downloadBusy = false;
let submittingDownload = false;
let downloadPoll;

function updateDownloadButton() {
    downloadButton.disabled = downloadBusy || submittingDownload;
    downloadCount.disabled = downloadBusy || submittingDownload;
    downloadButton.textContent = submittingDownload ? '正在准备…' : downloadBusy ? '下载中…' : '开始下载';
}

function renderDownloadJob(job) {
    if (!job) return;
    downloadBusy = !job.finishedAt;
    updateDownloadButton();

    const failed = job.errors.length;
    const deletionFailed = job.deletionErrors.length;
    const issues = failed + deletionFailed;
    const completed = job.deleted + issues;
    const percent = Math.round(100 * completed / job.total);
    const state = downloadBusy
        ? (job.saved + failed === job.total ? '正在删除服务端图片' : '正在下载')
        : issues ? '已结束，部分操作失败' : '已全部保存并删除服务端图片';
    downloadReport.dataset.state = downloadBusy ? 'running' : issues ? 'failed' : 'saved';
    if (downloadFields.state.textContent !== state) downloadFields.state.textContent = state;
    downloadFields.percent.textContent = `${percent}%`;
    downloadFields.progress.value = percent;
    downloadFields.waiting.textContent = job.total - completed - job.active.length;
    downloadFields.saved.textContent = job.saved;
    downloadFields.failed.textContent = failed;
    const deletionStatus = deletionFailed ? `，删除失败 ${deletionFailed} 张` : '';
    downloadFields.detail.textContent = `已处理 ${completed} / ${job.total} 张 · 服务端已删除 ${job.deleted} 张${deletionStatus} · ${job.elapsed} 秒`;

    downloadErrors.hidden = issues === 0;
    if (downloadErrorList.childElementCount !== issues || downloadErrorList.dataset.batch !== String(job.startedAt)) {
        downloadErrorList.dataset.batch = job.startedAt;
        const messages = [
            ...job.errors.map(({ name, reason }) => `${name} 下载失败：${reason}`),
            ...job.deletionErrors.map(({ name, reason }) => `${name} 已保存，服务端删除失败：${reason}`)
        ];
        downloadErrorList.replaceChildren(...messages.map(message => {
            const item = document.createElement('li');
            item.textContent = message;
            return item;
        }));
    }
}

async function requestDownloads(options) {
    const response = await fetch('/api/downloads', options);
    const result = await response.json();
    if (!response.ok && response.status !== 409) throw new Error(result.error || `请求失败（HTTP ${response.status}）`);
    return result;
}

function showDownloadError(error) {
    downloadNotice.hidden = false;
    downloadNotice.textContent = error.message;
}

async function refreshDownloads() {
    clearTimeout(downloadPoll);
    try {
        const { directory, job } = await requestDownloads();
        const destination = job && !job.finishedAt ? job.directory : directory;
        downloadDestination.textContent = `保存到 ${destination}`;
        downloadDestination.title = destination;
        downloadNotice.hidden = true;
        renderDownloadJob(job);
        if (downloadBusy) downloadPoll = setTimeout(refreshDownloads, 650);
    } catch (error) {
        if (!downloadDestination.title) downloadDestination.textContent = '未能读取 App 的下载目录';
        showDownloadError(error);
        if (downloadBusy) downloadPoll = setTimeout(refreshDownloads, 2500);
    } finally {
        updateDownloadButton();
    }
}

async function downloadCurrentBatch() {
    if (downloadButton.disabled) return;
    submittingDownload = true;
    downloadNotice.hidden = true;
    updateDownloadButton();
    try {
        const { job } = await requestDownloads({
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ count: downloadCount.valueAsNumber })
        });
        renderDownloadJob(job);
        await refreshDownloads();
    } catch (error) {
        showDownloadError(error);
    } finally {
        submittingDownload = false;
        updateDownloadButton();
    }
}

downloadForm.addEventListener('submit', event => {
    event.preventDefault();
    void downloadCurrentBatch();
});

// The installed generic download userscript binds G on document; use this page's batch instead.
window.addEventListener('keydown', event => {
    const target = event.target;
    if (event.isComposing || event.ctrlKey || event.altKey || event.shiftKey || event.key?.toLowerCase() !== 'g'
        || target?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target?.tagName)) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat && !downloadButton.disabled) downloadForm.requestSubmit();
}, true);

void refreshDownloads();
