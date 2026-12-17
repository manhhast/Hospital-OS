import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { Features, transform as lightningTransform } from 'lightningcss';
import path from 'path';
import { defineConfig, type Plugin } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';
import { PWA_API_DENYLIST_REGEX, PWA_MANIFEST } from './src/utils/pwaConfig';

const CHROME_109_TARGET = {
  chrome: 109 << 16,
};

function stripGradientColorSpace(css: string): string {
  // Chrome 109 (Windows 7) drops rules using CSS Color 4 interpolation like `to right in oklab`
  return css
    .replace(
      /(--tw-gradient-position\s*:[^;{}]+?)\s+in\s+(?:oklab|oklch|lab|lch|srgb|srgb-linear|hsl|hwb|xyz|xyz-d50|xyz-d65)\b/gi,
      '$1'
    )
    .replace(
      /((?:linear|radial|conic)-gradient\([^()]*?)\s+in\s+(?:oklab|oklch|lab|lch|srgb|srgb-linear|hsl|hwb|xyz|xyz-d50|xyz-d65)\b/gi,
      '$1'
    );
}

function chrome109CssCompat(): Plugin {
  let isBuild = false;
  let shouldMinify = false;

  return {
    name: 'chrome109-css-compat',
    enforce: 'pre',
    configResolved(config) {
      isBuild = config.command === 'build';
      shouldMinify = isBuild && config.build.cssMinify !== false;
    },
    transform(code, id) {
      const cleanId = id.split('?')[0];
      const isCss = cleanId.endsWith('.css') || id.includes('&lang.css');
      if (!isCss) return null;

      const normalized = stripGradientColorSpace(code);
      const result = lightningTransform({
        filename: cleanId,
        code: Buffer.from(normalized),
        minify: shouldMinify,
        targets: CHROME_109_TARGET,
        exclude: Features.LogicalProperties | Features.DirSelector | Features.LightDark,
        errorRecovery: true,
      });

      return {
        code: stripGradientColorSpace(result.code.toString()),
        map: null,
      };
    },
  };
}

function devManifestPlugin(): Plugin {
  return {
    name: 'cls-dev-manifest',
    apply: 'serve',
    transformIndexHtml(html) {
      if (html.includes('rel="manifest"')) return html;
      return html.replace('</head>', '  <link rel="manifest" href="/manifest.webmanifest" />\n  </head>');
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const cleanUrl = (req.url || '').split('?')[0];
        if (cleanUrl === '/manifest.webmanifest') {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
          res.end(JSON.stringify(PWA_MANIFEST));
          return;
        }
        next();
      });
    },
  };
}

export default defineConfig(() => {
  return {
    plugins: [
      react(),
      tailwindcss(),
      chrome109CssCompat(),
      devManifestPlugin(),
      VitePWA({
        registerType: 'autoUpdate',
        includeAssets: [
          'icon.svg',
          'apple-touch-icon.png',
          'pwa-192x192.png',
          'pwa-512x512.png',
          'maskable-icon-512x512.png',
        ],
        manifest: PWA_MANIFEST,
        workbox: {
          globPatterns: ['**/*.{js,css,html,ico,png,jpg,svg,woff,woff2}'],
          globIgnores: ['assets/aistudio/**'],
          maximumFileSizeToCacheInBytes: 6 * 1024 * 1024,
          navigateFallback: '/index.html',
          navigateFallbackDenylist: [PWA_API_DENYLIST_REGEX],
          cleanupOutdatedCaches: true,
          clientsClaim: true,
          skipWaiting: true,
          runtimeCaching: [
            {
              urlPattern: ({ url }) => url.pathname.startsWith('/api/'),
              handler: 'NetworkOnly',
            },
            {
              urlPattern: /^https:\/\/fonts\.googleapis\.com\/.*/i,
              handler: 'StaleWhileRevalidate',
              options: {
                cacheName: 'cls-google-fonts-stylesheets',
                expiration: {
                  maxEntries: 10,
                  maxAgeSeconds: 60 * 60 * 24 * 30,
                },
              },
            },
            {
              urlPattern: /^https:\/\/fonts\.gstatic\.com\/.*/i,
              handler: 'CacheFirst',
              options: {
                cacheName: 'cls-google-fonts-webfonts',
                cacheableResponse: {
                  statuses: [0, 200],
                },
                expiration: {
                  maxEntries: 20,
                  maxAgeSeconds: 60 * 60 * 24 * 365,
                },
              },
            },
          ],
        },
        devOptions: {
          enabled: false,
        },
      }),
    ],
    build: {
      target: 'chrome109',
      cssTarget: 'chrome109',
      reportCompressedSize: false,
      rollupOptions: {
        maxParallelFileOps: 2,
        output: {
          manualChunks(id) {
            if (!id.includes('node_modules')) return undefined;
            if (id.includes('jspdf') || id.includes('html2canvas') || id.includes('dompurify')) {
              return 'vendor-pdf';
            }
            if (id.includes('recharts') || id.includes('d3-')) {
              return 'vendor-charts';
            }
            if (id.includes('read-excel-file') || id.includes('write-excel-file')) {
              return 'vendor-excel';
            }
            if (id.includes('firebase')) {
              return 'vendor-firebase';
            }
            if (id.includes('lucide-react')) {
              return 'vendor-icons';
            }
            if (id.includes('motion') || id.includes('framer-motion')) {
              return 'vendor-motion';
            }
            if (id.includes('react-dom') || id.includes('/react/')) {
              return 'vendor-react';
            }
            return undefined;
          },
        },
      },
    },
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
