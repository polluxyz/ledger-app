/** 桌機離線測試入口。只提供本機開發伺服器，不產出部署檔。 */
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const entryPath = '/import-review-test';
const html = `<!doctype html>
<html lang="zh-Hant">
  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>交易匯入審核測試</title>
  </head>
  <body>
    <div id="import-review-test"></div>
    <script type="module" src="/preview-entry.tsx"></script>
  </body>
</html>`;

export default defineConfig(({ command, isPreview, mode }) => {
  if (
    command !== 'serve' ||
    isPreview ||
    mode === 'production' ||
    process.env.NODE_ENV === 'production'
  )
    throw new Error('匯入審核測試入口僅供本機開發。');
  return {
    root: fileURLToPath(new URL('.', import.meta.url)),
    appType: 'custom',
    envDir: false,
    publicDir: false,
    optimizeDeps: { include: ['@ledger/shared'] },
    server: {
      host: '127.0.0.1',
      port: 0,
      strictPort: true,
      headers: { 'Cache-Control': 'no-store' },
      fs: { allow: [fileURLToPath(new URL('../../../../../', import.meta.url))] },
    },
    plugins: [
      react(),
      {
        name: 'import-review-test-entry',
        configResolved({ server }) {
          const proxy = server.proxy?.['/test-api'];
          if (
            typeof proxy !== 'string' ||
            !/^http:\/\/127\.0\.0\.1:\d+$/.test(proxy) ||
            server.host !== '127.0.0.1' ||
            server.port !== 0
          )
            throw new Error('請由隔離啟動器配置回環隨機埠。');
        },
        configureServer(server) {
          return () =>
            server.middlewares.use((request, response, next) => {
              if (request.url?.split('?')[0] !== entryPath || request.method !== 'GET')
                return next();
              void server.transformIndexHtml(entryPath, html).then((page) => {
                response.setHeader('Content-Type', 'text/html; charset=utf-8');
                response.setHeader('Cache-Control', 'no-store');
                response.end(page);
              }, next);
            });
        },
      },
    ],
  };
});
