import { fetchOthersConfig } from "../utils/sysConfig";
import { matchesFileType } from "../utils/mimeTypes";
import { readIndex } from "../utils/indexManager";
import { detectDevice, resolveOrientation, addClientHintsHeaders } from "./adaptive.js";
import { FALLBACK_IMAGE_BASE_PATH, FALLBACK_IMAGE_FILES } from "../utils/fallbackImages.js";

// CORS 跨域响应头
const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
};

function createResponseHeaders(mode) {
    const headers = new Headers(corsHeaders);
    if (mode === 'public') {
        headers.set('Cache-Control', 'no-store, no-cache, max-age=0, must-revalidate');
        headers.set('CDN-Cache-Control', 'no-store');
        headers.set('Cloudflare-CDN-Cache-Control', 'no-store');
    }
    return headers;
}

// 随机图配置在 isolate 内缓存 60 秒，避免每个随机图请求都读取一次数据库。
const RANDOM_CONFIG_CACHE_MS = 60 * 1000;
let randomConfigCache = null;
let randomConfigCachedAt = 0;

async function getRandomImageConfig(env) {
    const now = Date.now();
    if (randomConfigCache && now - randomConfigCachedAt < RANDOM_CONFIG_CACHE_MS) {
        return randomConfigCache;
    }
    const othersConfig = await fetchOthersConfig(env, { throwOnError: true });
    const randomImageAPI = othersConfig?.randomImageAPI || {};
    randomConfigCache = {
        enabled: randomImageAPI.enabled === true,
        allowedDir: String(randomImageAPI.allowedDir ?? ''),
    };
    randomConfigCachedAt = now;
    return randomConfigCache;
}

const FALLBACK_IMAGE_TYPES = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.avif': 'image/avif',
};

function getFallbackImageType(fileName) {
    const dot = fileName.lastIndexOf('.');
    return dot === -1 ? 'application/octet-stream' : (FALLBACK_IMAGE_TYPES[fileName.slice(dot).toLowerCase()] || 'application/octet-stream');
}

/**
 * 数据库不可用（额度耗尽、读取失败）时的本地随机图回退。
 * 图片存放在 frontend-dist/__fallback/bj_img，随静态资源一起部署。
 */
async function serveFallbackRandomImage(context, requestUrl, apiType) {
    const { env } = context;
    if (!FALLBACK_IMAGE_FILES.length) {
        return new Response(JSON.stringify({ error: 'No images found' }), {
            status: 404,
            headers: withJsonContentType(createResponseHeaders('public')),
        });
    }

    const fileName = FALLBACK_IMAGE_FILES[Math.floor(Math.random() * FALLBACK_IMAGE_FILES.length)];
    const assetPath = `${FALLBACK_IMAGE_BASE_PATH}/${String(fileName).split('/').map(encodeURIComponent).join('/')}`;
    const imageUrl = new URL(assetPath, requestUrl.origin).toString();

    const headers = createResponseHeaders('public');
    headers.set('X-Content-Type-Options', 'nosniff');

    if (apiType === 'txt') {
        headers.set('Content-Type', 'text/plain; charset=utf-8');
        return new Response(imageUrl, { status: 200, headers });
    }
    if (apiType === 'json') {
        headers.set('Content-Type', 'application/json; charset=utf-8');
        return new Response(JSON.stringify({
            url: imageUrl,
            api: new URL(
                requestUrl.pathname.endsWith('/') ? requestUrl.pathname : `${requestUrl.pathname}/`,
                requestUrl.origin,
            ).toString(),
        }), { status: 200, headers });
    }

    let assetResponse = null;
    try {
        const assetRequest = new Request(imageUrl, { method: 'GET' });
        if (env && env.ASSETS && typeof env.ASSETS.fetch === 'function') {
            assetResponse = await env.ASSETS.fetch(assetRequest);
        } else {
            assetResponse = await fetch(assetRequest);
        }
    } catch (error) {
        console.error('Failed to load local fallback image:', error);
    }

    const contentType = assetResponse && assetResponse.ok
        ? (assetResponse.headers.get('Content-Type') || getFallbackImageType(fileName))
        : '';
    // 资源缺失或误返回 SPA index.html 时不能当作图片返回。
    if (!contentType.toLowerCase().startsWith('image/')) {
        return new Response(JSON.stringify({ error: 'No images found' }), {
            status: 404,
            headers: withJsonContentType(headers),
        });
    }

    headers.set('Content-Type', contentType);
    headers.set('Content-Disposition', 'inline');
    const contentLength = assetResponse.headers.get('Content-Length');
    if (contentLength) headers.set('Content-Length', contentLength);
    return new Response(assetResponse.body, { status: 200, headers });
}

export async function onRequest(context) {
    return handleRandomImageRequest(context);
}

export async function handleRandomImageRequest(context, { mode = 'legacy' } = {}) {
    // Contents of context object
    const {
      request, // same as existing Worker API
      env, // same as existing Worker API
      params, // if filename includes [id] or [[path]]
      waitUntil, // same as ctx.waitUntil in existing Worker API
      next, // used for middleware or to fetch assets
      data, // arbitrary space for passing data between middlewares
    } = context;
    const requestUrl = new URL(request.url);

    if (request.method === 'OPTIONS') {
        return new Response(null, { headers: corsHeaders });
    }

    if (mode === 'public' && request.method !== 'GET') {
        const headers = createResponseHeaders(mode);
        headers.set('Allow', 'GET, OPTIONS');
        return new Response(JSON.stringify({ error: 'Method not allowed' }), {
            status: 405,
            headers: withJsonContentType(headers),
        });
    }

    const apiType = mode === 'public'
        ? (requestUrl.searchParams.get('type') || 'img').trim().toLowerCase()
        : null;
    if (mode === 'public' && !['img', 'txt', 'json'].includes(apiType)) {
        const headers = createResponseHeaders(mode);
        return new Response(JSON.stringify({ error: 'type must be img, txt or json' }), {
            status: 400,
            headers: withJsonContentType(headers),
        });
    }

    // 读取其他设置。公开 API 在数据库不可用（例如每日额度耗尽）时回退到本地图片。
    let randomImageAPI;
    if (mode === 'public') {
        try {
            randomImageAPI = await getRandomImageConfig(env);
        } catch (error) {
            console.error('Random image API config unavailable, using local fallback:', error);
            return await serveFallbackRandomImage(context, requestUrl, apiType);
        }
    } else {
        const othersConfig = await fetchOthersConfig(env);
        randomImageAPI = othersConfig?.randomImageAPI || {};
    }
    const allowRandom = randomImageAPI.enabled === true;
    const allowedDir = String(randomImageAPI.allowedDir ?? '');

    if (!allowRandom) {
        const headers = createResponseHeaders(mode);
        return new Response(JSON.stringify({ error: 'Random image API is disabled' }), {
            status: 403,
            headers: withJsonContentType(headers),
        });
    }

    // 处理允许的目录，每个目录调整为标准格式，去掉首尾空格，去掉开头的/，替换多个连续的/为单个/，去掉末尾的/
    const allowedDirList = allowedDir.split(',');
    const allowedDirListFormatted = allowedDirList.map(item => {
        return item.trim().replace(/^\/+/, '').replace(/\/{2,}/g, '/').replace(/\/$/, '');
    });

    // 新公开 API 只返回图片；兼容旧 /random 路由原有 content 参数。
    let fileType;
    if (mode === 'public') {
        fileType = ['image'];
    } else {
        fileType = requestUrl.searchParams.get('content');
        fileType = fileType == null ? ['image'] : fileType.split(',');
    }

    // 读取图片方向参数：landscape(横图), portrait(竖图), square(方图), auto(自适应)
    const orientationParam = requestUrl.searchParams.get('orientation') || '';

    // 根据参数值决定行为
    const VALID_ORIENTATIONS = ['landscape', 'portrait', 'square'];
    let orientation = '';
    let isAutoMode = false;

    if (VALID_ORIENTATIONS.includes(orientationParam)) {
        // 手动指定有效方向，直接使用
        orientation = orientationParam;
    } else if (orientationParam === 'auto') {
        // 自适应模式：检测设备并自动决策
        isAutoMode = true;
        const deviceInfo = detectDevice(request);
        orientation = resolveOrientation(deviceInfo);
    }
    // 其他情况（未指定或无效值）：orientation 保持空字符串，不过滤

    // 读取指定文件夹
    const paramDir = requestUrl.searchParams.get('dir') || '';
    const dir = paramDir.replace(/^\/+/, '').replace(/\/{2,}/g, '/').replace(/\/$/, '');

    // 检查是否在允许的目录中，或是允许目录的子目录
    let dirAllowed = false;
    for (let i = 0; i < allowedDirListFormatted.length; i++) {
        if (allowedDirListFormatted[i] === '' || dir === allowedDirListFormatted[i] || dir.startsWith(allowedDirListFormatted[i] + '/')) {
            dirAllowed = true;
            break;
        }
    }
    if (!dirAllowed) {
        return new Response(JSON.stringify({ error: "Directory not allowed" }), { status: 403, headers: createResponseHeaders(mode) });
    }

    // 调用randomFileList接口，读取数据库中的所有记录
    let allRecords;
    try {
        allRecords = await getRandomFileList(context, requestUrl, dir);
    } catch (error) {
        console.error('Random image list unavailable:', error);
        if (mode === 'public') {
            return await serveFallbackRandomImage(context, requestUrl, apiType);
        }
        return new Response(JSON.stringify({ error: 'Failed to load image list' }), {
            status: 500,
            headers: withJsonContentType(createResponseHeaders(mode)),
        });
    }

    // 筛选出符合fileType要求的记录。FileType 缺失或为通用类型时按扩展名兜底，
    // 兼容历史上被记成 application/octet-stream 的图片。
    allRecords = allRecords.filter(item => matchesFileType(item.FileType, item.name, fileType));

    // 保存过滤前的记录，用于自适应模式降级
    const allRecordsBeforeOrientationFilter = allRecords;

    // 根据图片方向筛选
    if (orientation && allRecords.length > 0) {
        const SQUARE_THRESHOLD = 0.1; // 宽高比差异小于10%视为方图
        allRecords = allRecords.filter(item => {
            // 如果没有尺寸信息，跳过该记录
            if (!item.Width || !item.Height) return false;

            const ratio = item.Width / item.Height;
            switch (orientation) {
                case 'landscape': // 横图：宽 > 高
                    return ratio > (1 + SQUARE_THRESHOLD);
                case 'portrait': // 竖图：高 > 宽
                    return ratio < (1 - SQUARE_THRESHOLD);
                case 'square': // 方图：宽 ≈ 高
                    return ratio >= (1 - SQUARE_THRESHOLD) && ratio <= (1 + SQUARE_THRESHOLD);
                default:
                    return true;
            }
        });
    }

    // 自适应模式降级：过滤后无匹配图片时，降级到全部图片
    if (isAutoMode && orientation && allRecords.length === 0) {
        allRecords = allRecordsBeforeOrientationFilter;
    }

    // 构建响应头：添加 CORS 跨域响应头，自适应模式下添加 Client Hints 协商头
    const responseHeaders = createResponseHeaders(mode);
    if (mode === 'public') {
        responseHeaders.set('X-Content-Type-Options', 'nosniff');
    }
    if (isAutoMode) {
        addClientHintsHeaders(responseHeaders);
    }

    if (allRecords.length === 0) {
        if (mode === 'public') {
            return await serveFallbackRandomImage(context, requestUrl, apiType);
        }
        return new Response(JSON.stringify({}), { status: 200, headers: responseHeaders });
    }

    const randomIndex = Math.floor(Math.random() * allRecords.length);
    const randomKey = allRecords[randomIndex];
    const randomPath = '/file/' + randomKey.name;

    if (mode === 'public') {
        const encodedRandomPath = '/file/' + String(randomKey.name).split('/').map(encodeURIComponent).join('/');
        const imageUrl = new URL(encodedRandomPath, requestUrl.origin).toString();
        if (apiType === 'txt') {
            const headers = new Headers(responseHeaders);
            headers.set('Content-Type', 'text/plain; charset=utf-8');
            return new Response(imageUrl, { status: 200, headers });
        }
        if (apiType === 'json') {
            const headers = new Headers(responseHeaders);
            headers.set('Content-Type', 'application/json; charset=utf-8');
            return new Response(JSON.stringify({
                url: imageUrl,
                api: new URL(
                    requestUrl.pathname.endsWith('/') ? requestUrl.pathname : `${requestUrl.pathname}/`,
                    requestUrl.origin,
                ).toString(),
            }), { status: 200, headers });
        }

        // 由服务端读取图像并返回内容，客户端始终收到图片响应而非图片 URL 重定向。
        let imageResponse;
        try {
            imageResponse = await fetch(imageUrl);
        } catch (error) {
            console.error('Failed to load selected image, using local fallback:', error);
            return await serveFallbackRandomImage(context, requestUrl, apiType);
        }
        if (!imageResponse.ok || (imageResponse.status >= 300 && imageResponse.status < 400)) {
            return await serveFallbackRandomImage(context, requestUrl, apiType);
        }

        const imageHeaders = new Headers(responseHeaders);
        imageHeaders.set('Content-Type', imageResponse.headers.get('Content-Type') || randomKey.FileType || 'application/octet-stream');
        imageHeaders.set('Content-Disposition', 'inline');
        const contentLength = imageResponse.headers.get('Content-Length');
        if (contentLength) imageHeaders.set('Content-Length', contentLength);
        return new Response(imageResponse.body, {
            status: imageResponse.status,
            headers: imageHeaders,
        });
    }

    let randomUrl = randomPath;
    const randomType = requestUrl.searchParams.get('type');
    const resType = requestUrl.searchParams.get('form');

    // if param 'type' is set to 'url', return the full URL
    if (randomType == 'url') {
        randomUrl = requestUrl.origin + randomPath;
    }

    // if param 'type' is set to 'img', return the image
    if (randomType == 'img') {
        // Return an image response
        randomUrl = requestUrl.origin + randomPath;
        let contentType = 'image/jpeg';
        const imgHeaders = new Headers(responseHeaders);
        return new Response(await fetch(randomUrl).then(res => {
            contentType = res.headers.get('content-type');
            return res.blob();
        }), {
            headers: (() => {
                imgHeaders.set('Content-Type', contentType || 'image/jpeg');
                return imgHeaders;
            })(),
            status: 200
        });
    }

    if (resType == 'text') {
        return new Response(randomUrl, { status: 200, headers: responseHeaders });
    }
    return new Response(JSON.stringify({ url: randomUrl }), { status: 200, headers: responseHeaders });
}

function withJsonContentType(headers) {
    headers.set('Content-Type', 'application/json; charset=utf-8');
    return headers;
}

async function getRandomFileList(context, url, dir) {
    // 检查缓存中是否有记录，有则直接返回
    const cache = caches.default;
    const cacheKey = `${url.origin}/api/randomFileList?dir=${dir}`;
    try {
        const cacheRes = await cache.match(cacheKey);
        if (cacheRes) {
            const cachedText = await cacheRes.text();
            try {
                return JSON.parse(cachedText);
            } catch (error) {
                console.warn('Invalid random file list cache entry:', error.message);
            }
        }
    } catch (error) {
        console.warn('Failed to read random file list cache:', error.message);
    }

    const indexResult = await readIndex(context, { directory: dir, count: -1, includeSubdirFiles: true, accessStatus: 'normal' });
    if (indexResult.success === false) {
        // 数据库不可用（如 D1/KV 额度耗尽）时不能缓存空列表，否则恢复后 24 小时内仍无图。
        throw new Error('Random file list unavailable');
    }

    // 仅保留记录的name和metadata中的必要字段
    const allRecords = (indexResult.files || []).map(item => {
        return {
            name: item.id,
            FileType: item.metadata?.FileType,
            Width: item.metadata?.Width,
            Height: item.metadata?.Height
        }
    });

    // 空列表不缓存，便于后续上传图片后立即生效
    if (allRecords.length > 0) {
        try {
            // 缓存结果，缓存时间为24小时
            await cache.put(cacheKey, new Response(JSON.stringify(allRecords), {
                headers: {
                    "Content-Type": "application/json",
                }
            }), {
                expirationTtl: 24 * 60 * 60
            });
        } catch (error) {
            console.warn('Failed to store random file list cache:', error.message);
        }
    }

    return allRecords;
}