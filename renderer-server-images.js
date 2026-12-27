async function openServerDownloadPage() {
    const status = document.getElementById('serverImageLoadStatus');
    const button = document.getElementById('loadServerImagesBtn');
    button.disabled = true;
    status.textContent = '正在连接下载服务…';
    try {
        await window.electronAPI.openServerDownloadPage();
        status.textContent = '';
    } catch (error) {
        status.textContent = `无法打开下载页：${error.message}`;
    } finally {
        button.disabled = false;
    }
}
