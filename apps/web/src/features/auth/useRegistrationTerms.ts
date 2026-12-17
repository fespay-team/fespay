import { useEffect, useRef, useState } from 'react';
import { readJsonResponse } from './authHttp';
import { hasOnlyKeys } from './responseChecks';
import { isTermsVersion, termsBase, termsLink } from './termsPath';
import type { Registration } from './registration';

export interface TermsPage {
  version: string;
  url: string;
  sha256: string;
  paragraphs: { heading: boolean; text: string }[];
}

type TermsEdition = Pick<TermsPage, 'version' | 'sha256'>;

// A missing page can return the application's HTML with status 200.
export async function fetchTerms(
  url: string, rejected: string | undefined, signal: AbortSignal, displayed?: TermsEdition,
) {
  if (!termsLink(url)) throw Error('Invalid registration terms path');
  const options: RequestInit = {
    credentials: 'omit', redirect: 'error', cache: 'no-store', mode: 'same-origin',
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  };
  const response = await fetch(termsBase + 'current.json', options);
  if (response.status !== 200) throw Error('Terms version unavailable');
  const current = await readJsonResponse(response);
  if (!hasOnlyKeys(current, ['version', 'sha256']) || !isTermsVersion(current.version)
    || typeof current.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(current.sha256)) throw Error('Invalid terms version');
  const { version, sha256 } = current;
  if (BigInt(version) < BigInt(url.slice(termsBase.length)) || (rejected && BigInt(version) <= BigInt(rejected))) {
    throw Error('Current terms have not been deployed');
  }
  if (displayed && (BigInt(version) < BigInt(displayed.version)
    || (version === displayed.version && sha256 !== displayed.sha256))) {
    throw Error('The same edition cannot be replaced or rolled back');
  }
  const path = termsBase + version;
  const page = await fetch(path, { ...options, headers: { Accept: 'text/html' } });
  if (page.status !== 200 || page.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'text/html') {
    throw Error('Terms unavailable');
  }
  const bytes = await page.arrayBuffer();
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if (Array.from(hash, x => x.toString(16).padStart(2, '0')).join('') !== sha256) throw Error('Terms content changed');
  const html = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  signal.throwIfAborted();
  return { version, url: path, sha256, html };
}

function readPage({ html, ...info }: Awaited<ReturnType<typeof fetchTerms>>): TermsPage {
  // Keep fetched markup inert. Only plain text ever reaches the registration form.
  const template = document.createElement('template');
  template.innerHTML = html;
  const article = template.content.querySelector('article[data-registration-terms]');
  if (!article || article.getAttribute('data-registration-terms') !== info.version) throw Error('Wrong terms page');
  const paragraphs = Array.from(article.querySelectorAll('h2,p'), node => ({
    heading: node.tagName === 'H2', text: node.textContent.trim(),
  }));
  if (!paragraphs.some(p => !p.heading && p.text)) throw Error('Empty terms');
  return { ...info, paragraphs };
}

// Reconnecting also triggers a new client policy check. A pending submission
// must not continue using the permission captured before that check.
export function observeTermsConfirmation(
  cancel: () => void, signal: AbortSignal, page: EventTarget = document, events: EventTarget = window,
) {
  page.addEventListener('visibilitychange', cancel, { signal });
  events.addEventListener('pagehide', cancel, { signal });
  events.addEventListener('online', cancel, { signal });
}

type TermsState = { status: 'loading' | 'unavailable' }
  | { status: 'ready' | 'confirming'; page: TermsPage; changed: boolean };

export function useRegistrationTerms(registration?: Registration) {
  const [state, setState] = useState<TermsState>({ status: 'loading' });
  const request = useRef<AbortController | null>(null);
  // Retain the last verified edition across failures, even when the page is no longer shown.
  const displayed = useRef<TermsEdition | undefined>(undefined);
  const url = registration?.termsUrl;
  const rejected = registration?.rejectedVersion;

  async function load(previous?: TermsPage) {
    if (!url || request.current) return;
    const current = new AbortController();
    request.current = current;
    function cancelSubmission() {
      current.abort();
      setState({ status: 'unavailable' });
    }
    if (previous) observeTermsConfirmation(cancelSubmission, current.signal);
    setState(previous
      ? { status: 'confirming', page: previous, changed: Boolean(rejected || previous.url !== url) }
      : { status: 'loading' });
    try {
      const page = readPage(await fetchTerms(url, rejected, current.signal, displayed.current));
      if (current.signal.aborted) return;
      displayed.current = { version: page.version, sha256: page.sha256 };
      const changed = Boolean(rejected || page.url !== url);
      setState({ status: 'ready', page, changed });
      // Even an in-flight version update needs a fresh explicit consent.
      if (previous && previous.version === page.version && previous.sha256 === page.sha256) return page.version;
    } catch {
      if (!current.signal.aborted) setState({ status: 'unavailable' });
    } finally {
      current.abort(); // Detach the confirmation listeners, including on successful reads.
      if (request.current === current) request.current = null;
    }
  }

  useEffect(() => {
    if (!url) return;
    void load();
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [url, rejected]);

  return {
    state, retry: () => void load(),
    confirm: () => state.status === 'ready' ? load(state.page) : undefined,
  };
}
