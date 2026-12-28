import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoDir = path.resolve(__dirname, '..');

const SECRET = 'ri88-portfolio-test-session-secret-01234567';
const ORIGIN = 'https://me.ri88.org';

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function makeOwnerCookie(overrides = {}, secret = SECRET) {
  const now = Date.now();
  const payload = {
    sub: 'ri88-owner',
    email: 'rayyan.aldohian@gmail.com',
    iat: now,
    exp: now + 3600_000,
    ep: 1,
    mfa: false,
    ...overrides,
  };
  const payloadB64 = b64url(Buffer.from(JSON.stringify(payload), 'utf8'));
  const sig = b64url(crypto.createHmac('sha256', secret).update(payloadB64).digest());
  return `ri88_owner_session=${payloadB64}.${sig}`;
}

function createMockKv(initial = {}) {
  const store = new Map(Object.entries(initial));
  const stats = { getCalls: 0, listCalls: 0 };
  const kv = {
    async get(key, type) {
      stats.getCalls++;
      const v = store.get(key);
      if (v === undefined) return null;
      return type === 'json' ? structuredClone(v) : JSON.stringify(v);
    },
    async list() {
      stats.listCalls++;
      throw new Error('ADMIN_KV.list() is forbidden');
    },
  };
  return { kv, store, stats };
}

function createDiskAssets() {
  return {
    async fetch(req) {
      const u = new URL(req.url);
      let rel = u.pathname;
      if (rel === '/') rel = '/index.html';
      else if (['/about', '/experience', '/projects'].includes(rel)) rel += '.html';
      const filePath = path.join(repoDir, rel.replace(/^\/+/, ''));
      try {
        const data = await fs.readFile(filePath);
        const ct = filePath.endsWith('.html')
          ? 'text/html; charset=utf-8'
          : filePath.endsWith('.json')
            ? 'application/json; charset=utf-8'
            : 'application/octet-stream';
        return new Response(data, {
          status: 200,
          headers: { 'Content-Type': ct, 'Content-Length': String(data.byteLength), ETag: '"disk-etag"' },
        });
      } catch {
        return new Response('Not Found', { status: 404 });
      }
    },
  };
}

// =========================================================================
// PART A — _routes.json & _worker.js Tests
// =========================================================================

// 1. Validate _routes.json exact 11-route allowlist & 0 static asset matches
const routes = JSON.parse(await fs.readFile(path.join(repoDir, '_routes.json'), 'utf8'));
assert.equal(routes.version, 1);
assert.deepEqual(routes.exclude, []);
assert.deepEqual(routes.include, [
  '/',
  '/index.html',
  '/about',
  '/about.html',
  '/experience',
  '/experience.html',
  '/projects',
  '/projects.html',
  '/projects/*',
  '/api/portfolio-config.json',
  '/api/ri88-health',
]);

for (const staticPath of [
  '/assets/hero-character-workstation-1080p.mp4',
  '/style.css',
  '/main.js',
  '/data/portfolio-data.json',
  '/robots.txt',
  '/sitemap.xml',
]) {
  assert.ok(!routes.include.includes(staticPath), `Static path ${staticPath} must NOT match _routes.json`);
}

const { default: worker } = await import(`file://${path.join(repoDir, '_worker.js')}`);
const ASSETS = createDiskAssets();

// 2. Isolate 10s cache hit + owner/health/config bypass + zero kv.list()
{
  const { kv, stats } = createMockKv({
    'ri88:control:v1': {
      version: 1,
      updatedAt: '2026-12-28T10:00:00.000Z',
      sessionEpoch: 2,
      sessionRevokedBefore: 123456789,
      maintenance: { me: { enabled: false, message: 'internal', retryAfter: 300 } },
      banner: { enabled: false, text: '', targets: ['all'] },
      portfolio: {
        availability: { active: null, textAr: null, textEn: null },
        bio: { headlineAr: null, headlineAccentAr: null, leadAr: null, leadEn: null, aboutAr: null, aboutEn: null },
        social: { email: null, whatsapp: null, linkedin: null, github: null, x: null },
        projects: { hidden: [], order: [], custom: [] },
      },
    },
  });
  const env = { ADMIN_KV: kv, ASSETS, RI88_SESSION_SECRET: SECRET };

  const r1 = await worker.fetch(new Request(`${ORIGIN}/`), env);
  assert.equal(r1.status, 200);
  const html1 = await r1.text();
  assert.ok(!html1.includes('id="ri88-portfolio-override"'), 'Empty sparse portfolio should not inject override script');
  const r2 = await worker.fetch(new Request(`${ORIGIN}/about.html`), env);
  assert.equal(r2.status, 200);
  assert.equal(stats.getCalls, 1, 'Expected 10s isolate cache hit on second anonymous HTML request');

  // Owner cookie bypasses cache
  await worker.fetch(new Request(`${ORIGIN}/`, { headers: { cookie: makeOwnerCookie({ ep: 2 }) } }), env);
  assert.equal(stats.getCalls, 2);

  // /api/ri88-health bypasses cache
  const rHealth = await worker.fetch(new Request(`${ORIGIN}/api/ri88-health`), env);
  assert.equal(stats.getCalls, 3);
  assert.equal(rHealth.status, 200);
  assert.equal(rHealth.headers.get('cache-control'), 'no-store');
  assert.equal(rHealth.headers.get('access-control-allow-origin'), '*');
  assert.deepEqual(await rHealth.json(), {
    ok: true,
    platform: 'me',
    maintenance: false,
    updatedAt: '2026-12-28T10:00:00.000Z',
  });

  // /api/portfolio-config.json bypasses cache and NEVER leaks sessionEpoch/sessionRevokedBefore/maintenance
  const rCfg = await worker.fetch(new Request(`${ORIGIN}/api/portfolio-config.json`), env);
  assert.equal(stats.getCalls, 4);
  assert.equal(rCfg.status, 200);
  assert.equal(rCfg.headers.get('cache-control'), 'public, max-age=5');
  assert.equal(rCfg.headers.get('access-control-allow-origin'), '*');
  const rawCfg = await rCfg.text();
  assert.ok(!rawCfg.includes('sessionEpoch'));
  assert.ok(!rawCfg.includes('sessionRevokedBefore'));
  assert.ok(!rawCfg.includes('maintenance'));
  const cfgJson = JSON.parse(rawCfg);
  assert.equal(cfgJson.ok, true);
  assert.equal(cfgJson.platform, 'me');
  assert.equal(cfgJson.updatedAt, '2026-12-28T10:00:00.000Z');
  assert.ok(cfgJson.portfolio && cfgJson.portfolio.availability && cfgJson.portfolio.bio && cfgJson.portfolio.social && cfgJson.portfolio.projects);
  assert.equal(stats.listCalls, 0);
}

// 3. Fail-open when ADMIN_KV is unbound or throws
{
  assert.equal((await worker.fetch(new Request(`${ORIGIN}/`), { ASSETS, __RI88_CONTROL_NO_CACHE: true })).status, 200);
  assert.equal(
    (await worker.fetch(new Request(`${ORIGIN}/`), {
      ASSETS,
      ADMIN_KV: { async get() { throw new Error('KV failure'); } },
      __RI88_CONTROL_NO_CACHE: true,
    })).status,
    200
  );
}

// 4. Maintenance 503 + Owner Bypass + epoch/revoked/HMAC + Banner before <main id="main-content">
{
  const now = Date.now();
  const { kv, store } = createMockKv({
    'ri88:control:v1': {
      version: 1,
      sessionEpoch: 1,
      sessionRevokedBefore: 0,
      maintenance: { me: { enabled: true, message: 'صيانة البورتفوليو', retryAfter: 240 } },
      banner: {
        enabled: true,
        text: 'إعلان $& مهم',
        linkText: 'اطلع',
        linkUrl: 'https://www.ri88.org/news',
        tone: 'info',
        targets: ['me'],
      },
    },
  });
  const env = { ADMIN_KV: kv, ASSETS, RI88_SESSION_SECRET: SECRET, __RI88_CONTROL_NO_CACHE: true };

  // Non-owner -> 503
  const r503 = await worker.fetch(new Request(`${ORIGIN}/`), env);
  assert.equal(r503.status, 503);
  assert.equal(r503.headers.get('retry-after'), '240');
  assert.equal(r503.headers.get('cache-control'), 'no-store');
  assert.equal(r503.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.equal(r503.headers.get('x-content-type-options'), 'nosniff');
  const html503 = await r503.text();
  assert.ok(html503.includes('صيانة البورتفوليو'));
  assert.ok(html503.includes('https://www.ri88.org'));

  // Valid owner -> 200 + Owner Bypass + Banner positioned right before <main id="main-content"> with margin-top:4rem
  const rOwner = await worker.fetch(
    new Request(`${ORIGIN}/projects/naht-web.html`, { headers: { cookie: makeOwnerCookie({ iat: now, ep: 1 }) } }),
    env
  );
  assert.equal(rOwner.status, 200);
  assert.equal(rOwner.headers.get('x-ri88-owner-bypass'), '1');
  assert.equal(rOwner.headers.get('cache-control'), 'private, no-store');
  assert.equal(rOwner.headers.get('content-length'), null);
  assert.equal(rOwner.headers.get('etag'), null);
  const ownerHtml = await rOwner.text();
  const bannerPos = ownerHtml.indexOf('id="ri88-ctrl-banner"');
  const mainPos = ownerHtml.indexOf('<main id="main-content"');
  assert.ok(bannerPos > 0 && mainPos > bannerPos, 'Banner must be injected right before <main id="main-content">');
  assert.ok(ownerHtml.slice(bannerPos, bannerPos + 500).includes('margin-top:4rem'), 'Banner must clear fixed 4rem .site-header');
  assert.ok(ownerHtml.includes('إعلان $&amp; مهم'));
  assert.ok(ownerHtml.includes('معاينة المالك — وضع الصيانة مفعّل'));

  // Bad HMAC / expired / revoked / wrong epoch -> 503
  assert.equal((await worker.fetch(new Request(`${ORIGIN}/`, { headers: { cookie: makeOwnerCookie({}, 'wrong-secret-0123456789') } }), env)).status, 503);
  assert.equal((await worker.fetch(new Request(`${ORIGIN}/`, { headers: { cookie: makeOwnerCookie({ exp: now - 1 }) } }), env)).status, 503);
  store.set('ri88:control:v1', {
    version: 1,
    sessionEpoch: 3,
    sessionRevokedBefore: now,
    maintenance: { me: { enabled: true, retryAfter: 300 } },
  });
  assert.equal((await worker.fetch(new Request(`${ORIGIN}/`, { headers: { cookie: makeOwnerCookie({ iat: now - 1000, ep: 3 }) } }), env)).status, 503);
  assert.equal((await worker.fetch(new Request(`${ORIGIN}/`, { headers: { cookie: makeOwnerCookie({ iat: now + 1000, ep: 2 }) } }), env)).status, 503);
  assert.equal((await worker.fetch(new Request(`${ORIGIN}/`, { headers: { cookie: makeOwnerCookie({ iat: now + 1000, ep: 3 }) } }), env)).status, 200);
}

// 5. Script break-out XSS test (</script><script>alert(1)</script>&$' + U+2028/U+2029)
{
  const maliciousBio = `</script><script>alert(1)</script>&$'\u2028mid\u2029end`;
  const { kv } = createMockKv({
    'ri88:control:v1': {
      version: 1,
      portfolio: {
        bio: { leadAr: maliciousBio },
      },
    },
  });
  const env = { ADMIN_KV: kv, ASSETS, RI88_SESSION_SECRET: SECRET, __RI88_CONTROL_NO_CACHE: true };
  const r = await worker.fetch(new Request(`${ORIGIN}/`), env);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  const html = await r.text();
  const scriptMatch = html.match(/<script id="ri88-portfolio-override">([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'Missing ri88-portfolio-override script');
  const scriptBody = scriptMatch[1];
  assert.ok(!scriptBody.includes('</script>'), 'Unescaped </script> inside inline override script!');
  assert.ok(scriptBody.includes('\\u003c/script\\u003e'), 'Expected escaped \\u003c/script\\u003e');
  assert.ok(!scriptBody.includes('\u2028') && !scriptBody.includes('\u2029'), 'Raw U+2028/U+2029 leaked into inline JS');
  // Execute the inline script in vm and verify exact round-trip string without HTML duplication
  const sb = { window: {} };
  vm.runInNewContext(scriptBody, sb);
  assert.equal(sb.window.__RI88_PORTFOLIO_OVERRIDE__.bio.leadAr, maliciousBio);
  // Ensure `$'` did not duplicate the document tail
  assert.equal((html.match(/<\/html>/gi) || []).length, 1, "Replacement $' must not duplicate HTML");
}

// =========================================================================
// PART B — main.js Sparse Override Hydration DOM Tests
// =========================================================================

// Lightweight standards-faithful DOM parser/evaluator for real HTML files
class MiniNode {
  constructor(nodeType, tagName = '', text = '') {
    this.nodeType = nodeType;
    this.tagName = tagName.toUpperCase();
    this._text = text;
    this.attrs = new Map();
    this.childNodes = [];
    this.parentNode = null;
    this.hidden = false;
    this.style = {};
    this._listeners = new Map();
  }
  get children() {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }
  get id() {
    return this.attrs.get('id') || '';
  }
  set id(v) {
    this.attrs.set('id', String(v));
  }
  get lang() {
    return this.attrs.get('lang') || '';
  }
  set lang(v) {
    this.attrs.set('lang', String(v));
  }
  get className() {
    return this.attrs.get('class') || '';
  }
  set className(v) {
    this.attrs.set('class', String(v));
  }
  get classList() {
    const self = this;
    const list = () => (self.className || '').split(/\s+/).filter(Boolean);
    return {
      contains(c) { return list().includes(c); },
      add(c) { const s = new Set(list()); s.add(c); self.className = [...s].join(' '); },
      remove(c) { self.className = list().filter((x) => x !== c).join(' '); },
      toggle(c) { if (this.contains(c)) this.remove(c); else this.add(c); },
    };
  }
  get textContent() {
    if (this.nodeType === 3) return this._text;
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(v) {
    if (this.nodeType === 3) {
      this._text = String(v);
      return;
    }
    this.childNodes = [];
    const s = String(v);
    if (s.length) this.appendChild(new MiniNode(3, '', s));
  }
  get innerHTML() {
    return this.childNodes.map((c) => c.outerHTML).join('');
  }
  set innerHTML(html) {
    this.childNodes = [];
    const parsed = parseHtmlFragment(String(html || ''));
    for (const ch of parsed) this.appendChild(ch);
  }
  get outerHTML() {
    if (this.nodeType === 3) return this._text;
    const a = [...this.attrs.entries()].map(([k, v]) => ` ${k}="${String(v).replace(/"/g, '&quot;')}"`).join('');
    return `<${this.tagName.toLowerCase()}${a}>${this.innerHTML}</${this.tagName.toLowerCase()}>`;
  }
  getAttribute(k) {
    const key = String(k).toLowerCase();
    return this.attrs.has(key) ? this.attrs.get(key) : null;
  }
  setAttribute(k, v) {
    this.attrs.set(String(k).toLowerCase(), String(v));
  }
  hasAttribute(k) {
    return this.attrs.has(String(k).toLowerCase());
  }
  appendChild(child) {
    if (child.parentNode) {
      const idx = child.parentNode.childNodes.indexOf(child);
      if (idx >= 0) child.parentNode.childNodes.splice(idx, 1);
    }
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
    this.parentNode = null;
  }
  addEventListener(ev, fn) {
    if (!this._listeners.has(ev)) this._listeners.set(ev, []);
    this._listeners.get(ev).push(fn);
  }
  contains(node) {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  matches(selector) {
    return selector.split(',').some((s) => matchesSimpleChain(this, s.trim()));
  }
  querySelectorAll(selector) {
    const parts = selector.split(',').map((s) => s.trim()).filter(Boolean);
    const out = [];
    const walk = (node) => {
      for (const ch of node.children) {
        if (parts.some((p) => matchesSimpleChain(ch, p))) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

function matchesCompound(el, token) {
  if (!el || el.nodeType !== 1) return false;
  let rest = token;
  const tagMatch = rest.match(/^[a-zA-Z0-9_-]+/);
  if (tagMatch) {
    if (el.tagName !== tagMatch[0].toUpperCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  while (rest.length > 0) {
    if (rest[0] === '.') {
      const m = rest.match(/^\.([a-zA-Z0-9_-]+)/);
      if (!m || !el.classList.contains(m[1])) return false;
      rest = rest.slice(m[0].length);
    } else if (rest[0] === '#') {
      const m = rest.match(/^#([a-zA-Z0-9_-]+)/);
      if (!m || el.id !== m[1]) return false;
      rest = rest.slice(m[0].length);
    } else if (rest[0] === '[') {
      const m = rest.match(/^\[([a-zA-Z0-9_-]+)(?:([\^*]?)=["']?([^"'\]]*)["']?)?\]/);
      if (!m) return false;
      const [, attr, op, val] = m;
      const actual = el.getAttribute(attr);
      if (op === undefined) {
        if (actual === null) return false;
      } else if (op === '') {
        if (actual !== val) return false;
      } else if (op === '^') {
        if (actual === null || !actual.startsWith(val)) return false;
      } else if (op === '*') {
        if (actual === null || !actual.includes(val)) return false;
      }
      rest = rest.slice(m[0].length);
    } else {
      return false;
    }
  }
  return true;
}

function matchesSimpleChain(el, selector) {
  const tokens = selector.split(/\s+/).filter(Boolean);
  if (!tokens.length || !matchesCompound(el, tokens[tokens.length - 1])) return false;
  let cur = el.parentNode;
  for (let i = tokens.length - 2; i >= 0; i--) {
    let found = false;
    while (cur && cur.nodeType === 1) {
      if (matchesCompound(cur, tokens[i])) {
        found = true;
        cur = cur.parentNode;
        break;
      }
      cur = cur.parentNode;
    }
    if (!found) return false;
  }
  return true;
}

const VOID_TAGS = new Set(['META', 'LINK', 'IMG', 'BR', 'HR', 'INPUT', 'SOURCE', 'PATH']);

function parseHtmlFragment(html) {
  const root = new MiniNode(1, 'ROOT');
  const stack = [root];
  const rx = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9-]+)\s*>|<([a-zA-Z0-9-]+)((?:\s+[^<>]*?)?)\s*(\/?)>|([^<]+)/g;
  let m;
  while ((m = rx.exec(html))) {
    const cur = stack[stack.length - 1];
    if (m[0].startsWith('<!--')) continue;
    if (m[1]) {
      const closeTag = m[1].toUpperCase();
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tagName === closeTag) {
          stack.length = i;
          break;
        }
      }
    } else if (m[2]) {
      const tag = m[2].toUpperCase();
      const el = new MiniNode(1, tag);
      const attrStr = m[3] || '';
      const attrRx = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
      let am;
      while ((am = attrRx.exec(attrStr))) {
        el.setAttribute(am[1], am[2] ?? am[3] ?? am[4] ?? '');
      }
      cur.appendChild(el);
      const selfClose = Boolean(m[4]) || VOID_TAGS.has(tag);
      if (!selfClose && tag !== 'SCRIPT' && tag !== 'STYLE') {
        stack.push(el);
      } else if (tag === 'SCRIPT' || tag === 'STYLE') {
        const endRx = new RegExp(`</${tag}>`, 'i');
        endRx.lastIndex = 0;
        const rest = html.slice(rx.lastIndex);
        const endM = rest.match(endRx);
        if (endM) {
          el.textContent = rest.slice(0, endM.index);
          rx.lastIndex += endM.index + endM[0].length;
        }
      }
    } else if (m[5]) {
      cur.appendChild(new MiniNode(3, '', m[5]));
    }
  }
  return [...root.childNodes];
}

const mainJsSource = await fs.readFile(path.join(repoDir, 'main.js'), 'utf8');
const portfolioDataJson = JSON.parse(await fs.readFile(path.join(repoDir, 'data/portfolio-data.json'), 'utf8'));

function runMainJsOnPage(htmlContent, { pathname = '/', override = undefined, cmsData = portfolioDataJson } = {}) {
  const docRoot = new MiniNode(1, 'DOCUMENT');
  for (const n of parseHtmlFragment(htmlContent)) docRoot.appendChild(n);
  const htmlEl = docRoot.querySelector('html') || new MiniNode(1, 'HTML');
  htmlEl.lang = htmlEl.getAttribute('lang') || 'ar';
  const headEl = docRoot.querySelector('head') || new MiniNode(1, 'HEAD');
  const bodyEl = docRoot.querySelector('body') || new MiniNode(1, 'BODY');

  const storageMap = new Map();
  const domListeners = new Map();
  const documentObj = {
    documentElement: htmlEl,
    head: headEl,
    body: bodyEl,
    title: '',
    querySelector: (s) => docRoot.querySelector(s),
    querySelectorAll: (s) => docRoot.querySelectorAll(s),
    getElementById: (id) => docRoot.querySelector(`#${id}`),
    createElement: (tag) => new MiniNode(1, tag),
    createTextNode: (txt) => new MiniNode(3, '', String(txt)),
    addEventListener: (ev, fn) => {
      if (!domListeners.has(ev)) domListeners.set(ev, []);
      domListeners.get(ev).push(fn);
    },
  };

  let resolveFetch;
  const fetchPromise = new Promise((r) => { resolveFetch = r; });

  const winListeners = new Map();
  const windowObj = {
    document: documentObj,
    location: { pathname, origin: ORIGIN, href: ORIGIN + pathname },
    localStorage: {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
      removeItem: (k) => storageMap.delete(k),
    },
    addEventListener: (ev, fn) => {
      if (!winListeners.has(ev)) winListeners.set(ev, []);
      winListeners.get(ev).push(fn);
    },
    matchMedia: () => ({ matches: false }),
    scrollY: 0,
    innerHeight: 900,
    self: null,
    top: null,
    __RI88_PORTFOLIO_OVERRIDE__: override,
  };
  windowObj.self = windowObj;
  windowObj.top = windowObj;

  const sandbox = {
    window: windowObj,
    document: documentObj,
    localStorage: windowObj.localStorage,
    console,
    URL,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: () => 0,
    fetch: () => fetchPromise.then(() => ({ ok: true, json: async () => structuredClone(cmsData) })),
  };
  vm.runInNewContext(mainJsSource, sandbox);
  for (const fn of domListeners.get('DOMContentLoaded') || []) fn();

  return {
    window: windowObj,
    document: documentObj,
    winListeners,
    setLanguage: sandbox.setLanguage,
    finishCmsFetch: async () => {
      resolveFetch();
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
    },
  };
}

const indexHtml = await fs.readFile(path.join(repoDir, 'index.html'), 'utf8');
const aboutHtml = await fs.readFile(path.join(repoDir, 'about.html'), 'utf8');
const projectsHtml = await fs.readFile(path.join(repoDir, 'projects.html'), 'utf8');
const ri88CaseHtml = await fs.readFile(path.join(repoDir, 'projects/ri88.html'), 'utf8');

// B1. No override -> graceful no-op; live contact info preserved even after portfolio-data.json resolves
{
  const env = runMainJsOnPage(indexHtml, { pathname: '/' });
  await env.finishCmsFetch();
  const mailLinks = env.document.querySelectorAll('a[href^="mailto:"]');
  assert.ok(mailLinks.length >= 2);
  for (const a of mailLinks) {
    assert.equal(a.getAttribute('href'), 'mailto:Rayyan.aldohian@gmail.com');
  }
  const waLinks = env.document.querySelectorAll('a[href*="wa.me"]');
  assert.ok(waLinks.length >= 2);
  for (const a of waLinks) {
    assert.equal(a.getAttribute('href'), 'https://wa.me/966558113135');
  }
}

// B2. Sparse override with null/empty social -> live contact links NEVER clobbered
{
  const env = runMainJsOnPage(indexHtml, {
    pathname: '/',
    override: {
      social: { email: null, whatsapp: '', linkedin: null, github: '   ', x: null },
    },
  });
  await env.finishCmsFetch();
  assert.equal(env.document.querySelector('.cta-btn-wrap a[href^="mailto:"]').getAttribute('href'), 'mailto:Rayyan.aldohian@gmail.com');
  assert.equal(env.document.querySelector('.cta-btn-wrap a[href*="wa.me"]').getAttribute('href'), 'https://wa.me/966558113135');
}

// B3. Availability + Bio + XSS + applyCmsData race + AR<->EN toggle on index.html
{
  const xssLead = 'وصف مخصص <img src=x onerror=alert(1)>';
  const env = runMainJsOnPage(indexHtml, {
    pathname: '/',
    override: {
      availability: { active: false, textAr: 'مشغول حالياً', textEn: 'Currently booked' },
      bio: {
        headlineAr: 'ريان يبني أنظمة النمو',
        headlineAccentAr: 'بالذكاء الاصطناعي',
        leadAr: xssLead,
        leadEn: 'Custom English Lead',
      },
    },
  });
  // Trigger async portfolio-data.json fetch (race test)
  await env.finishCmsFetch();

  const pill = env.document.querySelector('.status-pill');
  assert.equal(pill.getAttribute('data-ri88-available'), 'false');
  assert.ok(env.document.getElementById('ri88-avail-style'), 'Expected muted pulsing-dot style rule');
  assert.equal(env.document.querySelector('.status-pill [data-i18n="hero_status"]').textContent, 'مشغول حالياً');

  const h1 = env.document.querySelector('.hero-title');
  assert.equal(h1.querySelector('.accent-span').textContent, 'بالذكاء الاصطناعي');
  assert.ok(h1.textContent.includes('ريان يبني أنظمة النمو'));

  const leadEl = env.document.querySelector('.hero-desc[data-i18n="hero_lead"]');
  assert.equal(leadEl.textContent, xssLead);
  assert.equal(leadEl.querySelectorAll('img').length, 0, 'XSS payload must NOT create child <img>');

  // Toggle AR -> EN -> AR
  env.setLanguage('en');
  assert.equal(env.document.querySelector('.status-pill [data-i18n="hero_status"]').textContent, 'Currently booked');
  assert.equal(env.document.querySelector('.hero-desc[data-i18n="hero_lead"]').textContent, 'Custom English Lead');

  env.setLanguage('ar');
  assert.equal(env.document.querySelector('.status-pill [data-i18n="hero_status"]').textContent, 'مشغول حالياً');
  assert.equal(env.document.querySelector('.hero-desc[data-i18n="hero_lead"]').textContent, xssLead);
}

// B4. About page bio override preserves both <p> nodes across AR<->EN switching
{
  const env = runMainJsOnPage(aboutHtml, {
    pathname: '/about.html',
    override: {
      bio: {
        aboutAr: 'فقرة عربية مخصصة واحدة فقط',
        aboutEn: null,
      },
    },
  });
  await env.finishCmsFetch();
  const p1 = env.document.querySelector('.about-story [data-i18n="about_p1"]');
  const p2 = env.document.querySelector('.about-story [data-i18n="about_p2"]');
  assert.equal(p1.textContent, 'فقرة عربية مخصصة واحدة فقط');
  assert.equal(p1.hidden, false);
  assert.equal(p2.hidden, true);

  // Switch to EN (no aboutEn override) -> both default paragraphs visible again
  env.setLanguage('en');
  assert.equal(p1.hidden, false);
  assert.equal(p2.hidden, false);
  assert.ok(p1.textContent.length > 10);
}

// B5. Social overrides scoped to .cta-btn-wrap & footer .footer-links; javascript: rejected; case study repo link untouched
{
  const env = runMainJsOnPage(indexHtml, {
    pathname: '/',
    override: {
      social: {
        email: 'rayyan@ri88.org',
        whatsapp: '+966 55 111 2222',
        linkedin: 'https://www.linkedin.com/in/rayyan-new',
        github: 'javascript:alert(1)',
        x: 'https://x.com/rayyan_ri88',
      },
    },
  });
  await env.finishCmsFetch();
  assert.equal(env.document.querySelector('.cta-btn-wrap a[href^="mailto:"]').getAttribute('href'), 'mailto:rayyan@ri88.org');
  const footerMail = env.document.querySelector('footer.site-footer .footer-links a[href^="mailto:"]');
  assert.equal(footerMail.getAttribute('href'), 'mailto:rayyan@ri88.org');
  assert.equal(footerMail.textContent, 'rayyan@ri88.org');
  assert.equal(env.document.querySelector('.cta-btn-wrap a[href*="wa.me"]').getAttribute('href'), 'https://wa.me/966551112222');
  assert.equal(env.document.querySelector('.cta-btn-wrap a[href*="linkedin.com"]').getAttribute('href'), 'https://www.linkedin.com/in/rayyan-new');
  // javascript: github must be rejected -> original stays intact
  assert.equal(env.document.querySelector('.cta-btn-wrap a[href*="github.com"]').getAttribute('href'), 'https://github.com/iRayyanKoo');
  // X link appended cleanly to both .cta-social-group and .footer-links
  assert.equal(env.document.querySelector('.cta-social-group a[data-ri88-social="x"]').getAttribute('href'), 'https://x.com/rayyan_ri88');
  assert.equal(env.document.querySelector('footer.site-footer .footer-links a[data-ri88-social="x"]').getAttribute('href'), 'https://x.com/rayyan_ri88');

  // Valid GitHub override updates both .cta-btn-wrap and footer on index.html
  const ghEnv = runMainJsOnPage(indexHtml, {
    pathname: '/',
    override: { social: { github: 'https://github.com/rayyan-profile-new' } },
  });
  await ghEnv.finishCmsFetch();
  assert.equal(
    ghEnv.document.querySelector('.cta-btn-wrap a[href*="github.com"]').getAttribute('href'),
    'https://github.com/rayyan-profile-new'
  );
  assert.equal(
    ghEnv.document.querySelector('footer.site-footer .footer-links a[href*="github.com"]').getAttribute('href'),
    'https://github.com/rayyan-profile-new'
  );

  // Case study page projects/ri88.html: footer email updates, while case-study repo GitHub link stays 100% untouched!
  const csEnv = runMainJsOnPage(ri88CaseHtml, {
    pathname: '/projects/ri88.html',
    override: {
      social: { github: 'https://github.com/rayyan-profile-new', email: 'rayyan@ri88.org' },
    },
  });
  await csEnv.finishCmsFetch();
  const mainRepoLinks = csEnv.document.querySelectorAll('#main-content a[href*="github.com/iRayyankoo/Ri88"]');
  assert.ok(mainRepoLinks.length >= 1, 'Case-study GitHub repo link must NOT be mutated by social override');
  assert.equal(
    csEnv.document.querySelector('footer.site-footer .footer-links a[href^="mailto:"]').getAttribute('href'),
    'mailto:rayyan@ri88.org'
  );
}

// B6. Projects overrides (hidden, order, custom + XSS/URL safety) across BOTH index.html (.projects-grid) & projects.html (.projects-archive-list)
{
  const projectsOverride = {
    bio: { leadAr: 'وصف الرئيسية فقط' },
    projects: {
      hidden: ['naht-crm'],
      order: ['custom-nova', 'ri88-cx', 'naht-erp'],
      custom: [
        {
          id: 'custom-nova',
          titleAr: 'مشروع نوفا <script>alert(1)</script>',
          titleEn: 'Nova Project',
          taglineAr: 'وصف <img src=x onerror=alert(1)>',
          year: '2026',
          url: 'javascript:alert(1)',
          image: 'assets/../etc/passwd',
        },
        {
          id: 'custom-live',
          titleAr: 'منصة حية',
          url: 'https://www.ri88.org',
          image: 'assets/ri88-tech-card.svg',
        },
      ],
    },
  };

  // On index.html (.projects-grid)
  const idxEnv = runMainJsOnPage(indexHtml, { pathname: '/', override: projectsOverride });
  await idxEnv.finishCmsFetch();
  const gridCards = idxEnv.document.querySelector('.projects-grid').children.filter((c) => c.classList.contains('project-card'));
  assert.equal(gridCards.length, 8, '6 static + 2 custom cards expected on index.html');
  assert.equal(gridCards[0].getAttribute('data-project-slug'), 'custom-nova');
  assert.equal(gridCards[1].getAttribute('href'), 'projects/ri88-cx.html');
  assert.equal(gridCards[2].getAttribute('href'), 'projects/naht-erp.html');
  const hiddenCard = gridCards.find((c) => c.getAttribute('href') === 'projects/naht-crm.html');
  assert.equal(hiddenCard.hidden, true);
  assert.equal(hiddenCard.style.display, 'none');
  // Security checks on custom-nova
  assert.equal(gridCards[0].getAttribute('href'), '#work', 'javascript: custom project URL must be neutralized');
  assert.equal(gridCards[0].querySelectorAll('script').length, 0);
  assert.equal(gridCards[0].querySelectorAll('img').length, 0, 'Path traversal image must be rejected');
  assert.ok(gridCards[0].querySelector('.card-title').textContent.includes('<script>alert(1)</script>'));
  // Valid custom-live card
  const liveCard = gridCards.find((c) => c.getAttribute('data-project-slug') === 'custom-live');
  assert.equal(liveCard.getAttribute('href'), 'https://www.ri88.org/');
  assert.equal(liveCard.querySelector('img').getAttribute('src'), 'assets/ri88-tech-card.svg');

  // On projects.html (.projects-archive-list)
  const archEnv = runMainJsOnPage(projectsHtml, { pathname: '/projects.html', override: projectsOverride });
  await archEnv.finishCmsFetch();
  // Ensure projects.html .hero-desc[data-i18n="lead_projects_archive"] was NOT clobbered by bio.leadAr!
  const projHeroDesc = archEnv.document.querySelector('.hero-desc[data-i18n="lead_projects_archive"]');
  assert.notEqual(projHeroDesc.textContent, 'وصف الرئيسية فقط', 'projects.html lead must NOT be clobbered by hero_lead');

  const archRows = archEnv.document.querySelector('.projects-archive-list').children.filter((c) => c.classList.contains('project-archive-item'));
  assert.equal(archRows.length, 14, '12 static + 2 custom archive rows expected on projects.html');
  assert.equal(archRows[0].id, 'project-custom-nova');
  assert.equal(archRows[1].id, 'project-ri88-cx');
  assert.equal(archRows[2].id, 'project-naht-erp');
  const hiddenRow = archRows.find((r) => r.id === 'project-naht-crm');
  assert.equal(hiddenRow.hidden, true);
  assert.equal(archRows[0].querySelectorAll('script').length, 0);
  assert.equal(archRows[0].querySelectorAll('img').length, 0);
  assert.equal(archRows[0].querySelector('a.window-mockup').getAttribute('href'), '#project-custom-nova');
}

// B7. Regression (Fix 2): safeWhatsapp() rejects malicious non-HTTPS URLs containing >=7 digits and leaves live wa.me intact
{
  for (const badWa of [
    'javascript:alert(1234567)',
    'http://evil.com/966500000000',
    'data:text/html,123456789',
  ]) {
    const env = runMainJsOnPage(indexHtml, {
      pathname: '/',
      override: { social: { whatsapp: badWa } },
    });
    await env.finishCmsFetch();
    assert.equal(
      env.document.querySelector('.cta-btn-wrap a[href*="wa.me"]').getAttribute('href'),
      'https://wa.me/966558113135',
      `Malicious WhatsApp payload must NOT clobber live CTA link: ${badWa}`
    );
    assert.equal(
      env.document.querySelector('footer.site-footer .footer-links a[href*="wa.me"]').getAttribute('href'),
      'https://wa.me/966558113135',
      `Malicious WhatsApp payload must NOT clobber live footer link: ${badWa}`
    );
  }

  // Valid phone formatting & wa.me HTTPS URL still succeed
  for (const [goodWa, expectedHref] of [
    ['+966 55 123 4567', 'https://wa.me/966551234567'],
    ['https://wa.me/966551234567', 'https://wa.me/966551234567'],
  ]) {
    const env = runMainJsOnPage(indexHtml, {
      pathname: '/',
      override: { social: { whatsapp: goodWa } },
    });
    await env.finishCmsFetch();
    assert.equal(
      env.document.querySelector('.cta-btn-wrap a[href*="wa.me"]').getAttribute('href'),
      expectedHref,
      `Valid WhatsApp override failed: ${goodWa}`
    );
    assert.equal(
      env.document.querySelector('footer.site-footer .footer-links a[href*="wa.me"]').getAttribute('href'),
      expectedHref,
      `Valid footer WhatsApp override failed: ${goodWa}`
    );
  }
}

// B8. Regression (Fix 3): headlineAccentAr-only sparse override on raw index.html (with trailing whitespace after </span>) must NOT duplicate old accent
{
  // Verify exact raw index.html markup contains trailing newline/spaces after </span>
  const rawH1Match = indexHtml.match(/<h1 class="hero-title[\s\S]*?<\/h1>/);
  assert.ok(rawH1Match && rawH1Match[0].includes('</span>\n'), 'Expected raw index.html .hero-title to have trailing newline after </span>');

  const env = runMainJsOnPage(indexHtml, {
    pathname: '/',
    override: {
      bio: { headlineAr: null, headlineAccentAr: 'المتجددة.' },
    },
  });
  await env.finishCmsFetch();
  const h1 = env.document.querySelector('.hero-title');
  assert.equal(h1.querySelector('.accent-span').textContent, 'المتجددة.');
  assert.ok(!h1.textContent.includes('المدعومة بالذكاء الاصطناعي.'), 'Old accent text must NOT appear duplicated');
  assert.equal(
    h1.textContent.trim(),
    'أبني مسارات النمو، ذكاء الأعمال، والتجارب الرقمية المتجددة.'
  );
}

// B9. Regression (Hardening 5): Arabic-only custom project id receives non-empty fallback slug `custom-1`
{
  const arabicCustomOverride = {
    projects: {
      custom: [
        {
          id: 'مشروع جديد',
          titleAr: 'مشروع عربي',
          url: 'https://www.ri88.org',
        },
      ],
    },
  };
  const idxEnv = runMainJsOnPage(indexHtml, { pathname: '/', override: arabicCustomOverride });
  await idxEnv.finishCmsFetch();
  const customCard = idxEnv.document.querySelector('.projects-grid [data-ri88-custom-project="1"]');
  assert.ok(customCard, 'Expected custom project card in .projects-grid');
  assert.equal(customCard.getAttribute('data-project-slug'), 'custom-1');

  const archEnv = runMainJsOnPage(projectsHtml, { pathname: '/projects.html', override: arabicCustomOverride });
  await archEnv.finishCmsFetch();
  const customRow = archEnv.document.querySelector('.projects-archive-list [data-ri88-custom-project="1"]');
  assert.ok(customRow, 'Expected custom project row in .projects-archive-list');
  assert.equal(customRow.getAttribute('data-project-slug'), 'custom-1');
  assert.equal(customRow.id, 'project-custom-1');
}

// B10. Tier-5 (C2-GAP-1 & C2-GAP-3): Cross-origin postMessage XSS immunity & main.js coercion resilience
{
  const env = runMainJsOnPage(indexHtml, { pathname: '/' });
  await env.finishCmsFetch();
  const origTitle = env.document.querySelector('.hero-title').textContent;
  const msgListeners = env.winListeners.get('message') || [];
  assert.equal(msgListeners.length, 0, 'main.js must NOT register a legacy postMessage listener');
  for (const fn of msgListeners) {
    fn({
      origin: 'https://evil.example',
      data: {
        type: 'PORTFOLIO_UPDATE',
        data: {
          hero: { headline: { ar: '<img src=x onerror=alert(1)>' }, headlineAccent: { ar: '<svg onload=alert(2)>' }, lead: { ar: '<script>alert(3)</script>' } },
          marquee: [{ name: '<img src=x onerror=alert(4)>', logo: 'javascript:alert(5)' }],
        },
      },
    });
  }
  assert.equal(env.document.querySelector('.hero-title').textContent, origTitle);
  assert.equal(env.document.querySelector('.hero-title').querySelectorAll('img,svg,script,iframe').length, 0);
  assert.equal(env.document.querySelector('.hero-desc').querySelectorAll('img,svg,script,iframe').length, 0);

  // Coercion resilience in applyRi88PortfolioOverride with { toString: null, valueOf: null } & custom: [null, 42]
  const badObj = JSON.parse('{"toString":null,"valueOf":null}');
  const badEnv = runMainJsOnPage(indexHtml, {
    pathname: '/',
    override: {
      projects: {
        hidden: [badObj, 'naht-crm'],
        order: [badObj, 'naht-erp'],
        custom: [null, 42, { id: 'safe-p', titleAr: 'آمن', year: badObj }],
      },
    },
  });
  await badEnv.finishCmsFetch();
  assert.ok(badEnv.document.querySelector('.projects-grid [data-project-slug="safe-p"]'));
}

// B11. Tier-5 (C2-GAP-3, C2-GAP-4, C2-GAP-7): Worker KV coercion, server-side sanitizePortfolio & RFC 6265 cookies
{
  const badObj = JSON.parse('{"toString":null,"valueOf":null}');
  const { kv, store, stats } = createMockKv({
    'ri88:control:v1': {
      version: 1,
      updatedAt: badObj,
      sessionEpoch: badObj,
      sessionRevokedBefore: badObj,
      banner: { enabled: true, text: badObj, linkText: badObj, linkUrl: badObj, tone: badObj, targets: ['all'] },
      maintenance: { me: { enabled: false, message: badObj, retryAfter: badObj } },
      portfolio: {
        projects: {
          hidden: [badObj],
          order: [badObj],
          custom: [{ id: 'p1', titleAr: 'مشروع', year: badObj }],
        },
      },
    },
  });
  const env = { ADMIN_KV: kv, ASSETS: createDiskAssets(), RI88_SESSION_SECRET: SECRET, __RI88_CONTROL_NO_CACHE: true };
  assert.equal((await worker.fetch(new Request(`${ORIGIN}/`), env)).status, 200);
  const cfgRes = await worker.fetch(new Request(`${ORIGIN}/api/portfolio-config.json`), env);
  assert.equal(cfgRes.status, 200);
  assert.equal((await cfgRes.json()).updatedAt, null);

  // Server-side defense-in-depth sanitizePortfolio() (C2-GAP-4)
  store.set('ri88:control:v1', {
    version: 1,
    portfolio: {
      social: {
        email: 'bad"onclick=alert(1)@evil.com',
        whatsapp: 'javascript:alert(1234567)',
        linkedin: 'javascript:alert(1)',
        github: 'data:text/html,<svg/onload=alert(1)>',
        x: '//evil.example/phish',
      },
      projects: {
        custom: [
          { id: 'bad1', titleAr: 'Bad1', url: 'vbscript:msgbox(1)', image: 'assets/../../etc/passwd' },
          { id: 'bad2', titleAr: 'Bad2', url: '  JAVASCRIPT:alert(1)', image: 'http://insecure.example/a.png' },
          { id: 'bad3', titleAr: 'Bad3', url: 'https://evil.example/\nfoo', image: 'javascript:alert(1)' },
          { id: 'good', titleAr: 'Good', url: 'https://www.ri88.org/work', image: 'assets/foo.svg' },
        ],
      },
    },
  });
  const badCfgJson = await (await worker.fetch(new Request(`${ORIGIN}/api/portfolio-config.json`), env)).json();
  assert.equal(badCfgJson.portfolio.social.email, null);
  assert.equal(badCfgJson.portfolio.social.whatsapp, null);
  assert.equal(badCfgJson.portfolio.social.linkedin, null);
  assert.equal(badCfgJson.portfolio.social.github, null);
  assert.equal(badCfgJson.portfolio.social.x, null);
  assert.equal(badCfgJson.portfolio.projects.custom[0].url, null);
  assert.equal(badCfgJson.portfolio.projects.custom[0].image, null);
  assert.equal(badCfgJson.portfolio.projects.custom[1].url, null);
  assert.equal(badCfgJson.portfolio.projects.custom[1].image, null);
  assert.equal(badCfgJson.portfolio.projects.custom[2].url, null);
  assert.equal(badCfgJson.portfolio.projects.custom[2].image, null);
  assert.equal(badCfgJson.portfolio.projects.custom[3].url, 'https://www.ri88.org/work');
  assert.equal(badCfgJson.portfolio.projects.custom[3].image, 'assets/foo.svg');

  const htmlWithSanitized = await (await worker.fetch(new Request(`${ORIGIN}/`), env)).text();
  const overrideSlice = htmlWithSanitized.slice(htmlWithSanitized.indexOf('window.__RI88_PORTFOLIO_OVERRIDE__'), htmlWithSanitized.indexOf('</head>'));
  for (const forbidden of ['javascript:', 'vbscript:', 'data:text/html', '//evil.example', '..']) {
    assert.ok(!overrideSlice.toLowerCase().includes(forbidden), `Inline override leaked forbidden payload: ${forbidden}`);
  }

  // Valid social values pass cleanly
  store.set('ri88:control:v1', {
    version: 1,
    portfolio: {
      social: {
        email: 'rayyan@ri88.org',
        whatsapp: '+966 55 111 2222',
        linkedin: 'https://linkedin.com/in/rayyan',
        github: 'https://github.com/iRayyankoo',
        x: 'https://x.com/rayyan',
      },
    },
  });
  const goodCfgJson = await (await worker.fetch(new Request(`${ORIGIN}/api/portfolio-config.json`), env)).json();
  assert.equal(goodCfgJson.portfolio.social.email, 'rayyan@ri88.org');
  assert.equal(goodCfgJson.portfolio.social.whatsapp, 'https://wa.me/966551112222');
  assert.equal(goodCfgJson.portfolio.social.linkedin, 'https://linkedin.com/in/rayyan');

  // Maintenance with poisoned KV + RFC 6265 strict cookies (C2-GAP-7)
  store.set('ri88:control:v1', {
    version: 1,
    sessionEpoch: badObj,
    sessionRevokedBefore: badObj,
    maintenance: { me: { enabled: true, message: badObj, retryAfter: badObj } },
  });
  const rMaintBad = await worker.fetch(new Request(`${ORIGIN}/`), env);
  assert.equal(rMaintBad.status, 503);
  assert.equal(rMaintBad.headers.get('retry-after'), '300');

  const validTok = makeOwnerCookie({ ep: 1 }).slice('ri88_owner_session='.length);
  for (const smuggled of [`ri88_owner_session =${validTok}`, `ri88_owner_session\t=${validTok}`]) {
    const rSmug = await worker.fetch(new Request(`${ORIGIN}/`, { headers: { cookie: smuggled } }), env);
    assert.equal(rSmug.status, 503, `Smuggled cookie "${smuggled}" must NOT grant Owner Bypass on me`);
  }
  const rFirstWins = await worker.fetch(
    new Request(`${ORIGIN}/`, { headers: { cookie: `ri88_owner_session=${validTok}; ri88_owner_session=stale_bad` } }),
    env
  );
  assert.equal(rFirstWins.status, 200, 'First valid owner cookie must win over trailing duplicate on me');
  assert.equal(rFirstWins.headers.get('x-ri88-owner-bypass'), '1');
  assert.equal(stats.listCalls, 0);
}

console.log('PASS [rayyan-portfolio]: F9 Portfolio Control Worker + main.js Sparse Override Hydration tests passed!');
