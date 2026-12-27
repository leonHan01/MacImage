const LEON_API_BASE_URL = 'http://192.168.3.35:8080';
const LEON_DOWNLOAD_WEB_PORT = 4317;
const SERVER_IMAGE_LOAD_LIMIT = 9_999;

async function fetchServerPictures(count, options) {
    const response = await fetch(`${LEON_API_BASE_URL}/api/leon/pictures?limit=${count}&shuffle=true`, options);
    if (!response.ok) {
        throw new Error(`服务端图片列表请求失败（HTTP ${response.status}）`);
    }
    const pictures = await response.json();
    if (!Array.isArray(pictures)) {
        throw new Error('服务端返回的图片列表格式无效');
    }
    return pictures;
}

async function deleteServerPicture(pictureId) {
    if (!Number.isSafeInteger(pictureId)) {
        return { deleted: false, deletionError: '图片 ID 无效，已跳过服务端删除' };
    }
    try {
        const response = await fetch(`${LEON_API_BASE_URL}/api/leon/pictures`, {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ pictureIds: [pictureId] }),
            redirect: 'error',
            signal: AbortSignal.timeout(20_000)
        });
        await response.body?.cancel();
        if (!response.ok) {
            throw new Error(`服务端删除请求失败（HTTP ${response.status}）`);
        }
        return { deleted: true };
    } catch (error) {
        return { deleted: false, deletionError: error.message };
    }
}

module.exports = {
    LEON_API_BASE_URL, LEON_DOWNLOAD_WEB_PORT, SERVER_IMAGE_LOAD_LIMIT, fetchServerPictures, deleteServerPicture
};
