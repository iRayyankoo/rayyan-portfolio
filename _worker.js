// Ri88 Portfolio (me.ri88.org) — Instant Control Layer & Dynamic Sparse Override Worker.
// Reads consolidated `ri88:control:v1` from `env.ADMIN_KV` (zero kv.list(), 10s isolate cache).
// Strictly HTML + /api/portfolio-config.json + /api/ri88-health only (via _routes.json).
const CTRL_KEY = 'ri88:control:v1';
const OWNER_COOKIE = 'ri88_owner_session';
const PLATFORM_ID = 'me';
const CACHE_TTL_MS = 10000;
let ctrlCache = { data: null, expiresAt: 0 };

function safeStr(v) {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return '';
}

function safeNum(v, fallback = 0) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

function escHtml(str) {
  return safeStr(str).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

function serializeSafeInlineJson(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function fnv1aHex(str) {
  let h = 2166136261;
  const s = safeStr(str);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function safeUrl(raw) {
  const s = safeStr(raw).trim();
  if (!s || /[\u0000-\u001f\u007f\\]/.test(s)) return '';
  if (s.startsWith('/')) {
    return s.startsWith('//') ? '' : s;
  }
  try {
    const u = new URL(s);
    if (u.protocol === 'https:') return u.href;
  } catch {}
  return '';
}

function normalizeTone(raw) {
  const t = safeStr(raw).trim().toLowerCase();
  if (t === 'warn' || t === 'warning') return 'warning';
  if (t === 'urgent' || t === 'danger') return 'danger';
  if (t === 'success') return 'success';
  return 'info';
}

function parseCookies(request) {
  const out = Object.create(null);
  const raw = request.headers.get('cookie') || '';
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trimStart();
    if (!name || /[\s\x00-\x1f\x7f]/.test(name)) continue;
    if (!Object.hasOwn(out, name)) out[name] = part.slice(idx + 1).trim();
  }
  return out;
}

function b64UrlEnc(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.byteLength; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64UrlDec(str) {
  const s = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '';
  const bin = atob(s + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function constEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ab = new TextEncoder().encode(a);
  const bb = new TextEncoder().encode(b);
  if (ab.byteLength !== bb.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < ab.byteLength; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}

async function signHmac(payloadB64, secret) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payloadB64));
  return b64UrlEnc(new Uint8Array(sig));
}

async function readControlConfig(env, bypassCache) {
  if (!env || !env.ADMIN_KV || typeof env.ADMIN_KV.get !== 'function') return {};
  const now = Date.now();
  if (!bypassCache && ctrlCache.data && now < ctrlCache.expiresAt) {
    return ctrlCache.data;
  }
  try {
    const val = await env.ADMIN_KV.get(CTRL_KEY, 'json');
    const cfg = val && typeof val === 'object' ? val : {};
    if (!bypassCache) {
      ctrlCache = { data: cfg, expiresAt: now + CACHE_TTL_MS };
    }
    return cfg;
  } catch {
    return {};
  }
}

async function verifyOwner(request, env, cfg) {
  const secret = String(env?.RI88_SESSION_SECRET || '').trim();
  if (secret.length < 16) return null;
  const token = parseCookies(request)[OWNER_COOKIE];
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [payloadB64, sig] = parts;
  let expected = '';
  try {
    expected = await signHmac(payloadB64, secret);
  } catch {
    return null;
  }
  if (!constEq(sig, expected)) return null;
  try {
    const data = JSON.parse(new TextDecoder().decode(b64UrlDec(payloadB64)));
    if (!data || data.sub !== 'ri88-owner') return null;
    if (typeof data.exp !== 'number' || !(data.exp > Date.now())) return null;
    const revokedBefore = safeNum(cfg?.sessionRevokedBefore, 0);
    if (revokedBefore > 0 && !(typeof data.iat === 'number' && data.iat >= revokedBefore)) return null;
    const epoch = safeNum(cfg?.sessionEpoch, 1) || 1;
    if (epoch > 1 && data.ep !== epoch) return null;
    return data;
  } catch {
    return null;
  }
}

function cleanStr(v, max = 2000) {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t ? t.slice(0, max) : null;
}

function safeHttpsUrl(raw, max = 500) {
  const s = cleanStr(raw, max);
  if (!s || /[\u0000-\u001f\u007f\\]/.test(s)) return null;
  try {
    const u = new URL(s);
    if (u.protocol === 'https:' && !u.username && !u.password && u.href.length <= max) {
      return u.href;
    }
  } catch {}
  return null;
}

function safeImageSrc(raw, max = 500) {
  const s = cleanStr(raw, max);
  if (!s || /[\u0000-\u001f\u007f\\]/.test(s)) return null;
  const abs = safeHttpsUrl(s, max);
  if (abs) return abs;
  if (/^assets\/[a-zA-Z0-9._/-]+$/.test(s) && !s.includes('..')) return s;
  return null;
}

function safeEmail(raw) {
  const s = cleanStr(raw, 254);
  if (!s || /[\u0000-\u001f\u007f]/.test(s)) return null;
  return /^[^\s@<>'"]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(s) ? s : null;
}

function safeWhatsapp(raw) {
  const s = cleanStr(raw, 240);
  if (!s || /[\u0000-\u001f\u007f\\]/.test(s)) return null;
  const abs = safeHttpsUrl(s, 240);
  if (abs) {
    try {
      const u = new URL(abs);
      if (u.hostname === 'wa.me' || u.hostname === 'api.whatsapp.com') return u.href;
    } catch {}
    return null;
  }
  if (!/^\+?[\d\s().-]+$/.test(s)) return null;
  const digits = s.replace(/\D+/g, '');
  if (digits.length >= 7 && digits.length <= 15) return `https://wa.me/${digits}`;
  return null;
}

function sanitizePortfolio(raw) {
  const p = raw && typeof raw === 'object' ? raw : {};
  const av = p.availability && typeof p.availability === 'object' ? p.availability : {};
  const bio = p.bio && typeof p.bio === 'object' ? p.bio : {};
  const soc = p.social && typeof p.social === 'object' ? p.social : {};
  const prj = p.projects && typeof p.projects === 'object' ? p.projects : {};

  const custom = Array.isArray(prj.custom)
    ? prj.custom
        .filter((item) => item && typeof item === 'object')
        .slice(0, 30)
        .map((item) => ({
          id: cleanStr(item.id || item.slug, 80),
          titleAr: cleanStr(item.titleAr || item.title, 180),
          titleEn: cleanStr(item.titleEn, 180),
          taglineAr: cleanStr(item.taglineAr || item.tagline, 300),
          taglineEn: cleanStr(item.taglineEn, 300),
          descriptionAr: cleanStr(item.descriptionAr || item.description, 800),
          descriptionEn: cleanStr(item.descriptionEn, 800),
          year: cleanStr(safeStr(item.year), 20),
          statusAr: cleanStr(item.statusAr || item.status, 80),
          statusEn: cleanStr(item.statusEn, 80),
          url: safeHttpsUrl(item.url || item.liveUrl, 500),
          image: safeImageSrc(item.image, 500),
        }))
    : [];

  return {
    availability: {
      active: typeof av.active === 'boolean' ? av.active : null,
      textAr: cleanStr(av.textAr, 160),
      textEn: cleanStr(av.textEn, 160),
    },
    bio: {
      headlineAr: cleanStr(bio.headlineAr, 240),
      headlineAccentAr: cleanStr(bio.headlineAccentAr, 160),
      leadAr: cleanStr(bio.leadAr, 600),
      leadEn: cleanStr(bio.leadEn, 600),
      aboutAr: cleanStr(bio.aboutAr, 4000),
      aboutEn: cleanStr(bio.aboutEn, 4000),
    },
    social: {
      email: safeEmail(soc.email),
      whatsapp: safeWhatsapp(soc.whatsapp),
      linkedin: safeHttpsUrl(soc.linkedin, 300),
      github: safeHttpsUrl(soc.github, 300),
      x: safeHttpsUrl(soc.x, 300),
    },
    projects: {
      hidden: Array.isArray(prj.hidden)
        ? prj.hidden.map((s) => cleanStr(safeStr(s), 80)).filter(Boolean).slice(0, 50)
        : [],
      order: Array.isArray(prj.order)
        ? prj.order.map((s) => cleanStr(safeStr(s), 80)).filter(Boolean).slice(0, 50)
        : [],
      custom,
    },
  };
}

function hasAnyPortfolioOverride(portfolio) {
  if (!portfolio) return false;
  const av = portfolio.availability || {};
  if (av.active !== null || av.textAr || av.textEn) return true;
  const bio = portfolio.bio || {};
  if (bio.headlineAr || bio.headlineAccentAr || bio.leadAr || bio.leadEn || bio.aboutAr || bio.aboutEn) return true;
  const soc = portfolio.social || {};
  if (soc.email || soc.whatsapp || soc.linkedin || soc.github || soc.x) return true;
  const prj = portfolio.projects || {};
  if ((prj.hidden && prj.hidden.length) || (prj.order && prj.order.length) || (prj.custom && prj.custom.length)) {
    return true;
  }
  return false;
}

function renderMaintenanceHtml(maint, themeCookie) {
  const initialTheme = themeCookie === 'light' || themeCookie === 'dark' ? themeCookie : '';
  const rawMsg = safeStr(maint?.message).trim().slice(0, 600);
  const msg = rawMsg || 'نقوم حاليًا بتحديث الموقع الشخصي لريان الضحيان. نعود خلال دقائق بإذن الله.';
  const themeAttr = initialTheme ? ` data-theme="${initialTheme}"` : '';
  return `<!doctype html><html lang="ar" dir="rtl"${themeAttr}><head>` +
    '<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">' +
    '<meta name="robots" content="noindex,nofollow"><title>ريان الضحيان · وضع الصيانة</title>' +
    '<script>(function(){try{var m=document.cookie.match(/(?:^|;\\s*)ri88_theme=(light|dark|system)/);var v=m?m[1]:(localStorage.getItem("ri88-reader-theme")||"system");var d=v==="dark"||(v!=="light"&&window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches);document.documentElement.setAttribute("data-theme",d?"dark":"light");}catch(e){}})();</script>' +
    '<style>' +
    ':root{color-scheme:light dark;--bg:#f5f5f7;--card:#ffffff;--ink:#14151a;--muted:#5c6070;--line:rgba(15,17,23,.1);--accent:#6d28d9;--accent-soft:rgba(109,40,217,.12)}' +
    ':root[data-theme="dark"]{--bg:#0b0c10;--card:#151722;--ink:#f4f6fb;--muted:#9ea5b8;--line:rgba(255,255,255,.11);--accent:#a78bfa;--accent-soft:rgba(167,139,250,.16)}' +
    '@media(prefers-color-scheme:dark){:root:not([data-theme="light"]){--bg:#0b0c10;--card:#151722;--ink:#f4f6fb;--muted:#9ea5b8;--line:rgba(255,255,255,.11);--accent:#a78bfa;--accent-soft:rgba(167,139,250,.16)}}' +
    '*{box-sizing:border-box}body{margin:0;min-height:100svh;display:grid;place-items:center;padding:24px;background:var(--bg);color:var(--ink);font-family:"IBM Plex Sans Arabic",-apple-system,BlinkMacSystemFont,"Segoe UI",Tahoma,sans-serif}' +
    '.card{width:100%;max-width:480px;background:var(--card);border:1px solid var(--line);border-radius:24px;padding:34px 28px;text-align:center;box-shadow:0 24px 60px rgba(0,0,0,.14)}' +
    '.badge{display:inline-flex;align-items:center;gap:8px;padding:6px 14px;border-radius:999px;background:var(--accent-soft);color:var(--accent);font-size:13px;font-weight:700;margin-bottom:18px}' +
    '.dot{width:8px;height:8px;border-radius:50%;background:var(--accent)}' +
    'h1{margin:0 0 6px;font-size:26px;line-height:1.3;font-weight:800}' +
    '.sub{margin:0 0 18px;font-size:14px;color:var(--muted)}' +
    '.msg{margin:0 0 26px;font-size:15px;line-height:1.8;color:var(--ink);white-space:pre-line}' +
    '.cta{display:inline-flex;align-items:center;justify-content:center;gap:8px;padding:12px 22px;border-radius:14px;background:var(--accent);color:#fff;text-decoration:none;font-size:14px;font-weight:700}' +
    ':root[data-theme="dark"] .cta{color:#0b0c10}' +
    '.foot{margin-top:20px;font-size:12px;color:var(--muted)}' +
    '</style></head><body><main class="card" role="main">' +
    '<div class="badge"><span class="dot" aria-hidden="true"></span><span>وضع الصيانة المؤقت</span></div>' +
    '<h1>ريان الضحيان</h1><p class="sub">ذكاء الأعمال · التسويق · التجارب الرقمية</p>' +
    `<p class="msg">${escHtml(msg)}</p>` +
    '<a class="cta" href="https://www.ri88.org">العودة إلى بوابة Ri88 الرئيسية</a>' +
    '<p class="foot">me.ri88.org · HTTP 503</p>' +
    '</main></body></html>';
}

function renderBannerHtml(banner) {
  if (!banner || banner.enabled !== true) return '';
  const text = safeStr(banner.text).trim().slice(0, 500);
  if (!text) return '';
  const targets = banner.targets;
  if (Array.isArray(targets) && targets.length > 0 && !targets.includes('all') && !targets.includes(PLATFORM_ID)) {
    return '';
  }
  const tone = normalizeTone(banner.tone);
  const url = safeUrl(banner.linkUrl);
  const linkText = safeStr(banner.linkText).trim().slice(0, 100);
  const dismissible = banner.dismissible !== false;
  const hashKey = `ri88:banner:dismissed:${fnv1aHex(`${text}|${url}`)}`;
  const palette = {
    info: { bg: '#0f2942', fg: '#f0f7ff', bd: 'rgba(147,197,253,.35)', lnk: '#93c5fd' },
    warning: { bg: '#3f2a08', fg: '#fef3c7', bd: 'rgba(252,211,77,.4)', lnk: '#fcd34d' },
    success: { bg: '#0c3326', fg: '#ecfdf5', bd: 'rgba(110,231,183,.35)', lnk: '#6ee7b7' },
    danger: { bg: '#47121d', fg: '#fff1f2', bd: 'rgba(253,164,175,.4)', lnk: '#fda4af' },
  }[tone];
  const linkHtml = url
    ? `<a href="${escHtml(url)}" style="color:${palette.lnk};font-weight:700;text-decoration:underline;margin-inline-start:10px;white-space:nowrap"${url.startsWith('https://') ? ' target="_blank" rel="noopener noreferrer"' : ''}>${escHtml(linkText || 'التفاصيل')}</a>`
    : '';
  const closeBtn = dismissible
    ? '<button type="button" id="ri88-ctrl-banner-close" aria-label="إغلاق الإعلان" style="background:rgba(255,255,255,.12);border:1px solid rgba(255,255,255,.2);color:inherit;border-radius:8px;width:28px;height:28px;display:inline-grid;place-items:center;cursor:pointer;flex:0 0 auto;font-size:15px;line-height:1">×</button>'
    : '';
  const scriptHtml = dismissible
    ? `<script>(function(){try{var k="${hashKey}";var el=document.getElementById("ri88-ctrl-banner");if(!el)return;if(sessionStorage.getItem(k)==="1"){el.remove();return;}var b=document.getElementById("ri88-ctrl-banner-close");if(b)b.addEventListener("click",function(){try{sessionStorage.setItem(k,"1");}catch(e){}el.remove();});}catch(e){}})();</script>`
    : '';
  return `<div id="ri88-ctrl-banner" role="region" aria-label="إعلان المنصة" dir="rtl" data-tone="${tone}" style="margin-top:4rem;position:relative;z-index:45;background:${palette.bg};color:${palette.fg};border-bottom:1px solid ${palette.bd};padding:10px 16px;font-family:'IBM Plex Sans Arabic',-apple-system,BlinkMacSystemFont,'Segoe UI',Tahoma,sans-serif;font-size:13.5px;line-height:1.5;display:flex;align-items:center;justify-content:center;gap:12px">` +
    `<div style="display:flex;align-items:center;justify-content:center;flex-wrap:wrap;gap:6px;text-align:center"><span>${escHtml(text)}</span>${linkHtml}</div>${closeBtn}</div>${scriptHtml}`;
}

function renderOwnerPillHtml() {
  return '<a id="ri88-owner-bypass-pill" data-ri88-owner-bypass="1" dir="rtl" href="https://admin.ri88.org/#ops" ' +
    'style="position:fixed;bottom:16px;inset-inline-start:16px;z-index:9999;display:inline-flex;align-items:center;gap:8px;padding:9px 14px;border-radius:999px;background:#111827;color:#fef3c7;border:1px solid rgba(251,191,36,.55);box-shadow:0 10px 28px rgba(0,0,0,.35);font-family:\'IBM Plex Sans Arabic\',-apple-system,BlinkMacSystemFont,\'Segoe UI\',Tahoma,sans-serif;font-size:12.5px;font-weight:700;text-decoration:none">' +
    '<span style="width:8px;height:8px;border-radius:50%;background:#fbbf24;display:inline-block" aria-hidden="true"></span>' +
    '<span>معاينة المالك — وضع الصيانة مفعّل</span></a>';
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const method = (request.method || 'GET').toUpperCase();
    const cookies = parseCookies(request);
    const hasOwnerCookie = Boolean(cookies[OWNER_COOKIE]);
    const bypassCache =
      Boolean(env?.__RI88_CONTROL_NO_CACHE) ||
      hasOwnerCookie ||
      pathname === '/api/ri88-health' ||
      pathname === '/api/portfolio-config.json';
    const cfg = await readControlConfig(env, bypassCache);
    const maint = cfg?.maintenance?.[PLATFORM_ID] || null;
    const maintEnabled = Boolean(maint && maint.enabled === true);
    const portfolio = sanitizePortfolio(cfg?.portfolio);

    if (pathname === '/api/ri88-health' && (method === 'GET' || method === 'HEAD')) {
      const payload = JSON.stringify({
        ok: true,
        platform: PLATFORM_ID,
        maintenance: maintEnabled,
        updatedAt: typeof cfg?.updatedAt === 'string' ? cfg.updatedAt : null,
      });
      return new Response(method === 'HEAD' ? null : payload, {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*',
        },
      });
    }

    if (pathname === '/api/portfolio-config.json' && (method === 'GET' || method === 'HEAD')) {
      const payload = JSON.stringify({
        ok: true,
        platform: PLATFORM_ID,
        updatedAt: typeof cfg?.updatedAt === 'string' ? cfg.updatedAt : null,
        portfolio,
      });
      return new Response(method === 'HEAD' ? null : payload, {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=5',
          'Access-Control-Allow-Origin': '*',
        },
      });
    }

    let ownerPayload = null;
    if (maintEnabled && hasOwnerCookie) {
      ownerPayload = await verifyOwner(request, env, cfg);
    }

    if (maintEnabled && !ownerPayload) {
      const retryAfter = Math.min(86400, Math.max(10, Math.floor(safeNum(maint?.retryAfter, 300) || 300)));
      const html = renderMaintenanceHtml(maint, cookies.ri88_theme || '');
      return new Response(method === 'HEAD' ? null : html, {
        status: 503,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Retry-After': String(retryAfter),
          'Cache-Control': 'no-store',
          'X-Robots-Tag': 'noindex, nofollow',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }

    const res = env?.ASSETS && typeof env.ASSETS.fetch === 'function'
      ? await env.ASSETS.fetch(request)
      : new Response('Not Found', { status: 404 });

    const isOwnerBypass = maintEnabled && Boolean(ownerPayload);
    const bannerHtml = renderBannerHtml(cfg?.banner);
    const hasOverride = hasAnyPortfolioOverride(portfolio);
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    const canInjectHtml = method === 'GET' && res.status === 200 && ct.includes('text/html');
    const needRewrite = canInjectHtml && (Boolean(bannerHtml) || isOwnerBypass || hasOverride);

    if (!isOwnerBypass && !needRewrite) {
      return res;
    }

    const headers = new Headers(res.headers);
    if (isOwnerBypass) {
      headers.set('X-Ri88-Owner-Bypass', '1');
      headers.set('Cache-Control', 'private, no-store');
    }

    if (!needRewrite) {
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
    }

    let out = await res.text();
    let modified = false;

    if (hasOverride && /<\/head>/i.test(out)) {
      const safeJson = serializeSafeInlineJson(portfolio);
      const overrideScript = `<script id="ri88-portfolio-override">window.__RI88_PORTFOLIO_OVERRIDE__=${safeJson};</script>`;
      out = out.replace(/<\/head>/i, (m) => overrideScript + m);
      modified = true;
    }

    if (bannerHtml) {
      if (/<main\b[^>]*id="main-content"[^>]*>/i.test(out)) {
        out = out.replace(/<main\b[^>]*id="main-content"[^>]*>/i, (m) => bannerHtml + m);
        modified = true;
      } else if (/<body\b[^>]*>/i.test(out)) {
        out = out.replace(/<body\b[^>]*>/i, (m) => m + bannerHtml);
        modified = true;
      }
    }

    if (isOwnerBypass && /<\/body>/i.test(out)) {
      const pillHtml = renderOwnerPillHtml();
      out = out.replace(/<\/body>/i, (m) => pillHtml + m);
      modified = true;
    }

    if (modified) {
      headers.delete('content-length');
      headers.delete('etag');
      if (!isOwnerBypass) {
        headers.set('Cache-Control', 'no-store');
      }
    }

    return new Response(out, { status: res.status, statusText: res.statusText, headers });
  },
};
