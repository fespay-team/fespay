import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Plugin } from 'vite';
import { isTermsVersion, termsBase, termsLink } from './src/features/auth/termsPath.ts';

// Only an explicit versioned path enables publication. No user or API data is needed.
export function registrationPages(): Plugin {
  const pages = new Map<string, string>();
  return {
    name: 'fespay-registration-terms',
    configResolved(config) {
      pages.clear();
      const url = termsLink(config.env.VITE_REGISTRATION_TERMS_URL);
      if (!url) return;
      const version = url.slice(termsBase.length);
      const folder = join(config.root, 'terms/registration');
      for (const file of readdirSync(folder)) {
        const id = file.replace(/\.html$/, '');
        if (file !== id + '.html' || !isTermsVersion(id) || BigInt(id) > BigInt(version)) continue;
        // The published bytes and digest must agree across CRLF and LF checkouts.
        const html = readFileSync(join(folder, file), 'utf8').replace(/\r\n/g, '\n');
        if (!html.includes(`<article data-registration-terms="${id}">`)) throw Error('Invalid terms: ' + file);
        pages.set(termsBase + id, html);
      }
      const current = pages.get(url);
      if (!current) throw Error('Missing registration terms: ' + url);
      const sha256 = createHash('sha256').update(current).digest('hex');
      pages.set(termsBase + 'current.json', JSON.stringify({ version, sha256 }));
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = req.url?.split('?')[0];
        if (!path?.startsWith(termsBase)) return next();
        const body = pages.get(path);
        res.setHeader('Cache-Control', 'no-store');
        if (!body) { res.writeHead(404).end(); return; }
        res.setHeader('Content-Type', path.endsWith('.json') ? 'application/json' : 'text/html; charset=utf-8');
        res.end(body);
      });
    },
    generateBundle() {
      for (const [path, source] of pages) {
        const fileName = path.slice(1) + (path.endsWith('.json') ? '' : '.html');
        this.emitFile({ type: 'asset', fileName, source });
      }
    },
    configurePreviewServer(server) {
      server.middlewares.use((req, _res, next) => {
        const path = req.url?.split('?')[0];
        if (termsLink(path)) req.url = path + '.html';
        next();
      });
    },
  };
}
