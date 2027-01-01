// Cloudflare Pages Advanced Mode 入口。
// 构建产物复制到 frontend-dist/_worker.js，使 Pages 项目无需单独配置 functions 目录
// 也能让 /api、/file、/upload、/api/manage 等动态路由进入 Worker。
import worker from './index.js';

export default {
    fetch(request, env, ctx) {
        return worker.fetch(request, env, ctx);
    },
};
