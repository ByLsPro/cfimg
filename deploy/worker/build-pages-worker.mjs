/**
 * 生成 frontend-dist/_worker.js。
 *
 * Cloudflare Pages 高级模式只要在构建输出目录发现 _worker.js，就会把它作为
 * Worker 部署，不再依赖项目根目录的 functions/ 目录是否被识别。这样只用
 * 源码/静态资源即可让 /api、/file、/upload、/api/manage 等动态路径正常工作。
 *
 * 用法：npm run build:pages-worker
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
// Wrangler 在部分 Windows 环境下无法写入系统临时目录，这里使用仓库内临时目录并在结束后清理。
const tmp = mkdtempSync(join(root, '.tmp-pages-worker-'));
const config = join(root, 'deploy/worker/wrangler.pages.toml');
const wrangler = join(root, 'node_modules/wrangler/bin/wrangler.js');

if (!existsSync(wrangler)) {
    console.error('wrangler not found. Run npm install first.');
    process.exit(1);
}

try {
    const result = spawnSync(process.execPath, [
        wrangler, 'deploy', '--dry-run', '--outdir', tmp, '--config', config,
    ], { cwd: root, encoding: 'utf8' });

    if (result.status !== 0) {
        console.error(result.stdout || '');
        console.error(result.stderr || '');
        process.exit(result.status || 1);
    }

    const bundlePath = join(tmp, 'pages-entry.js');
    if (!existsSync(bundlePath)) {
        console.error('wrangler did not produce pages-entry.js');
        process.exit(1);
    }

    const bundle = readFileSync(bundlePath, 'utf8')
        .replace(/\n?\/\/# sourceMappingURL=.*\s*$/, '\n');
    const outputPath = join(root, 'frontend-dist/_worker.js');
    writeFileSync(outputPath, bundle, 'utf8');
    console.log(`Generated ${outputPath} (${(bundle.length / 1024).toFixed(1)} KiB)`);
} finally {
    rmSync(tmp, { recursive: true, force: true });
}
