/**
 * Design Bible Worker
 *  - serves the built app (static assets)
 *  - GitHub sign-in (GitHub App user tokens), kept in an encrypted HttpOnly cookie
 *  - /gh/*  proxy to the GitHub API for the one configured repo, adding the user's token
 *  - /api/media  large media in R2, addressed by sha256
 *  - read-only mode: people who passed Cloudflare Access but haven't signed in with
 *    GitHub can read, using a read-only token from the GitHub App installation
 * Cloudflare Access sits in front of the whole hostname; when ACCESS_AUD is set the
 * Worker also verifies the Access token itself, so a request that skips Access is refused.
 */

export interface Env {
  ASSETS: Fetcher;
  MEDIA?: R2Bucket;
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
  SESSION_SECRET: string;
  REPO_OWNER: string;
  REPO_NAME: string;
  REPO_BRANCH?: string;
  ACCESS_TEAM_DOMAIN?: string; // e.g. your-team.cloudflareaccess.com
  ACCESS_AUD?: string;
  /** GitHub App private key (PEM). Enables read-only access for people without GitHub. */
  GITHUB_APP_PRIVATE_KEY?: string;
}

/** Read-only mode only when Access is verified by the Worker, so the repo never reads for anyone else. */
const readOnlyEnabled = (env: Env) => !!env.GITHUB_APP_PRIVATE_KEY && !!env.ACCESS_AUD && !!env.ACCESS_TEAM_DOMAIN;

const SESSION_COOKIE = 'db_session';
const STATE_COOKIE = 'db_oauth';
const SESSION_DAYS = 30;

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    try {
      let accessEmail: string | null = null;
      if (env.ACCESS_AUD) {
        const claims = await accessClaims(req, env);
        if (!claims) return new Response('Forbidden', { status: 403 });
        accessEmail = claims.email ?? null;
      }

      if (url.pathname === '/auth/login') return login(url, env);
      if (url.pathname === '/auth/callback') return callback(req, url, env);
      if (url.pathname === '/auth/logout') return logout(url);
      if (url.pathname === '/api/config') {
        return json({
          owner: env.REPO_OWNER, repo: env.REPO_NAME, branch: env.REPO_BRANCH || 'main', mediaEnabled: !!env.MEDIA,
          readOnly: readOnlyEnabled(env), email: accessEmail,
        });
      }
      if (url.pathname.startsWith('/gh/')) return proxy(req, url, env);
      if (url.pathname.startsWith('/api/media')) return media(req, url, env);
      if (url.pathname === '/api/oembed') return oembed(url);

      const res = await env.ASSETS.fetch(req);
      const out = new Response(res.body, res);
      out.headers.set('X-Frame-Options', 'DENY');
      out.headers.set('Referrer-Policy', 'same-origin');
      out.headers.set('X-Robots-Tag', 'noindex, nofollow');
      return out;
    } catch (e) {
      return new Response(`Error: ${(e as Error).message}`, { status: 500 });
    }
  },
};

// ---------- sign-in ----------

function login(url: URL, env: Env): Response {
  const state = randomHex(16);
  const ret = url.searchParams.get('return') || '/';
  const auth = new URL('https://github.com/login/oauth/authorize');
  auth.searchParams.set('client_id', env.GITHUB_CLIENT_ID.trim());
  auth.searchParams.set('redirect_uri', `${url.origin}/auth/callback`);
  auth.searchParams.set('state', state);
  return new Response(null, {
    status: 302,
    headers: {
      Location: auth.toString(),
      'Set-Cookie': cookie(STATE_COOKIE, `${state}|${encodeURIComponent(safeReturn(ret))}`, 600, url),
    },
  });
}

async function callback(req: Request, url: URL, env: Env): Promise<Response> {
  const [state, ret] = (readCookie(req, STATE_COOKIE) ?? '').split('|');
  if (!state || state !== url.searchParams.get('state')) return new Response('Sign-in expired; try again.', { status: 400 });
  const code = url.searchParams.get('code');
  if (!code) return new Response('Missing code', { status: 400 });

  const tokRes = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: env.GITHUB_CLIENT_ID.trim(), client_secret: env.GITHUB_CLIENT_SECRET.trim(), code }),
  });
  const tok = (await tokRes.json()) as TokenReply;
  if (!tok.access_token) return new Response(`GitHub sign-in failed: ${tok.error_description ?? 'no token'}`, { status: 400 });

  // Only people who can read the repo get a session.
  const repo = await gh(`/repos/${env.REPO_OWNER}/${env.REPO_NAME}`, tok.access_token);
  if (!repo.ok) return new Response('Your GitHub account does not have access to this design bible.', { status: 403 });

  const session = await encrypt(env, JSON.stringify(sessionFrom(tok)));
  const headers = new Headers({ Location: decodeURIComponent(ret || '/') });
  headers.append('Set-Cookie', cookie(SESSION_COOKIE, session, SESSION_DAYS * 86400, url));
  headers.append('Set-Cookie', cookie(STATE_COOKIE, '', 0, url));
  return new Response(null, { status: 302, headers });
}

function logout(url: URL): Response {
  return new Response(null, { status: 204, headers: { 'Set-Cookie': cookie(SESSION_COOKIE, '', 0, url) } });
}

interface TokenReply { access_token?: string; refresh_token?: string; expires_in?: number; error_description?: string }
/** The session cookie's contents: the GitHub token, and when it expires a refresh token for a new one. */
interface Session { t: string; r?: string; te?: number; exp: number }

function sessionFrom(tok: TokenReply): Session {
  return {
    t: tok.access_token!,
    ...(tok.refresh_token ? { r: tok.refresh_token, te: Date.now() + (tok.expires_in ?? 28800) * 1000 } : {}),
    exp: Date.now() + SESSION_DAYS * 864e5,
  };
}

async function token(req: Request, env: Env): Promise<string | null> {
  return (await sessionToken(req, env))?.t ?? null;
}

/**
 * The signed-in person's GitHub token. GitHub Apps that expire user tokens (the default for new
 * apps) hand out 8-hour tokens with a refresh token; this renews them shortly before they run out
 * and returns the new cookie to set.
 */
async function sessionToken(req: Request, env: Env): Promise<{ t: string; cookie?: string } | null> {
  const raw = readCookie(req, SESSION_COOKIE);
  if (!raw) return null;
  let s: Session;
  try { s = JSON.parse(await decrypt(env, raw)) as Session; } catch { return null; }
  if (s.exp <= Date.now()) return null;
  if (!s.te || !s.r || s.te - 10 * 60e3 > Date.now()) return { t: s.t };
  const res = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: env.GITHUB_CLIENT_ID.trim(), client_secret: env.GITHUB_CLIENT_SECRET.trim(), grant_type: 'refresh_token', refresh_token: s.r }),
  }).catch(() => null);
  const tok = (res && res.ok ? await res.json().catch(() => ({})) : {}) as TokenReply;
  if (!tok.access_token) {
    // Another request may have just used the refresh token; carry on with the old token while it lasts.
    return s.te > Date.now() ? { t: s.t } : null;
  }
  const next = { ...sessionFrom(tok), exp: s.exp };
  return { t: next.t, cookie: await encrypt(env, JSON.stringify(next)) };
}

// ---------- GitHub proxy ----------

async function proxy(req: Request, url: URL, env: Env): Promise<Response> {
  const path = url.pathname.slice(3); // drop "/gh"
  const sess = await sessionToken(req, env);
  let t = sess?.t ?? null;
  if (!t) {
    // Not signed in with GitHub: read-only access, if enabled. /user stays 401 so the app knows.
    const isRead = req.method === 'GET' || (req.method === 'POST' && path === '/graphql');
    if (!readOnlyEnabled(env) || path === '/user' || !isRead) return json({ message: 'Not signed in' }, 401);
    t = await installationToken(env);
  }
  const repoPrefix = `/repos/${env.REPO_OWNER}/${env.REPO_NAME}`;
  const allowed = path === '/user' || path === '/graphql' || path === repoPrefix || path.startsWith(repoPrefix + '/');
  if (!allowed) return json({ message: 'Not allowed' }, 403);
  if (path === '/graphql') {
    // GraphQL calls may only name this repository.
    const body = await req.clone().json().catch(() => null) as { variables?: Record<string, unknown>; query?: string } | null;
    const v = body?.variables ?? {};
    const q = body?.query ?? '';
    if (!q.includes('repository(owner:$o,name:$r)') || v.o !== env.REPO_OWNER || v.r !== env.REPO_NAME || /mutation/i.test(q)) {
      return json({ message: 'GraphQL limited to read queries on this repository' }, 403);
    }
  }
  const target = `https://api.github.com${path}${url.search}`;
  const res = await fetch(target, {
    method: req.method,
    body: ['GET', 'HEAD'].includes(req.method) ? undefined : await req.arrayBuffer(),
    headers: {
      Authorization: `Bearer ${t}`,
      Accept: req.headers.get('Accept') ?? 'application/vnd.github+json',
      'Content-Type': req.headers.get('Content-Type') ?? 'application/json',
      'User-Agent': 'design-bible-worker',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  const headers = new Headers();
  for (const h of ['Content-Type', 'ETag', 'X-RateLimit-Remaining']) {
    const v = res.headers.get(h);
    if (v) headers.set(h, v);
  }
  headers.set('Cache-Control', 'no-store');
  if (sess?.cookie) headers.append('Set-Cookie', cookie(SESSION_COOKIE, sess.cookie, SESSION_DAYS * 86400, url));
  return new Response(res.body, { status: res.status, headers });
}

function gh(path: string, t: string) {
  return fetch(`https://api.github.com${path}`, {
    headers: { Authorization: `Bearer ${t}`, Accept: 'application/vnd.github+json', 'User-Agent': 'design-bible-worker' },
  });
}

// ---------- YouTube titles ----------

/** Title and channel for a YouTube link. Only youtube.com/youtu.be URLs are looked up. */
async function oembed(url: URL): Promise<Response> {
  const target = url.searchParams.get('url') ?? '';
  let host = '';
  try { host = new URL(target).hostname.replace(/^(www\.|m\.|music\.)/, ''); } catch { /* invalid */ }
  if (host !== 'youtube.com' && host !== 'youtu.be') return json({ message: 'Only YouTube links' }, 400);
  const res = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(target)}`, {
    cf: { cacheTtl: 86400, cacheEverything: true },
  } as RequestInit);
  if (!res.ok) return json({ message: 'Not found' }, 404);
  const d = (await res.json()) as { title?: string; author_name?: string };
  return new Response(JSON.stringify({ title: d.title, author_name: d.author_name }), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, max-age=86400' },
  });
}

// ---------- media (R2) ----------

async function media(req: Request, url: URL, env: Env): Promise<Response> {
  if (!env.MEDIA) return new Response('Media storage is not configured', { status: 501 });
  const signedIn = !!(await token(req, env));
  if (!signedIn && !(req.method === 'GET' && readOnlyEnabled(env))) return new Response('Not signed in', { status: 401 });

  if (req.method === 'PUT' && url.pathname === '/api/media') {
    const data = await req.arrayBuffer();
    const hash = hex(await crypto.subtle.digest('SHA-256', data));
    const key = `sha256/${hash}`;
    if (!(await env.MEDIA.head(key))) {
      await env.MEDIA.put(key, data, { httpMetadata: { contentType: req.headers.get('Content-Type') ?? 'application/octet-stream' } });
    }
    return json({ key: hash });
  }

  const m = /^\/api\/media\/([a-f0-9]{64})$/.exec(url.pathname);
  if (req.method === 'GET' && m) {
    const key = `sha256/${m[1]}`;
    const range = parseRange(req.headers.get('Range'));
    const obj = await env.MEDIA.get(key, range ? { range } : undefined);
    if (!obj) return new Response('Not found', { status: 404 });
    const headers = new Headers();
    obj.writeHttpMetadata(headers);
    headers.set('Accept-Ranges', 'bytes');
    headers.set('Cache-Control', 'private, max-age=31536000, immutable');
    headers.set('ETag', obj.httpEtag);
    if (range && 'offset' in range) {
      const end = range.length != null ? range.offset + range.length - 1 : obj.size - 1;
      headers.set('Content-Range', `bytes ${range.offset}-${end}/${obj.size}`);
      headers.set('Content-Length', String(end - range.offset + 1));
      return new Response(obj.body, { status: 206, headers });
    }
    headers.set('Content-Length', String(obj.size));
    return new Response(obj.body, { headers });
  }
  return new Response('Not found', { status: 404 });
}

function parseRange(h: string | null): { offset: number; length?: number } | undefined {
  const m = h && /^bytes=(\d+)-(\d*)$/.exec(h);
  if (!m) return undefined;
  const start = Number(m[1]);
  return m[2] ? { offset: start, length: Number(m[2]) - start + 1 } : { offset: start };
}

// ---------- Cloudflare Access verification ----------

let jwks: { keys: (JsonWebKey & { kid: string })[]; at: number } | null = null;

/** "https://team.cloudflareaccess.com/" or "team" -> "team.cloudflareaccess.com" */
function teamHost(raw: string): string {
  const h = raw.trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase();
  return h.includes('.') ? h : `${h}.cloudflareaccess.com`;
}

async function accessKeys(env: Env): Promise<(JsonWebKey & { kid: string })[]> {
  if (jwks && Date.now() - jwks.at < 3600e3) return jwks.keys;
  const url = `https://${teamHost(env.ACCESS_TEAM_DOMAIN!)}/cdn-cgi/access/certs`;
  const r = await fetch(url);
  const text = await r.text();
  let keys: (JsonWebKey & { kid: string })[] | undefined;
  try { keys = (JSON.parse(text) as { keys?: (JsonWebKey & { kid: string })[] }).keys; } catch { /* not JSON */ }
  if (!r.ok || !keys?.length) {
    throw new Error(`Could not load Cloudflare Access keys from ${url} (HTTP ${r.status}: ${text.slice(0, 80)}). ` +
      'Check ACCESS_TEAM_DOMAIN in wrangler.toml: it should look like "your-team.cloudflareaccess.com".');
  }
  jwks = { keys, at: Date.now() };
  return keys;
}

async function accessClaims(req: Request, env: Env): Promise<{ email?: string } | null> {
  const jwt = req.headers.get('Cf-Access-Jwt-Assertion') ?? readCookie(req, 'CF_Authorization');
  if (!jwt || !env.ACCESS_TEAM_DOMAIN) return null;
  const [h, p, s] = jwt.split('.');
  if (!h || !p || !s) return null;
  let header: { kid: string; alg: string };
  let payload: { aud: string | string[]; exp: number; email?: string };
  try {
    header = JSON.parse(b64urlText(h));
    payload = JSON.parse(b64urlText(p));
  } catch { return null; }
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(env.ACCESS_AUD!.trim()) || payload.exp * 1000 < Date.now()) return null;
  const jwk = (await accessKeys(env)).find((k) => k.kid === header.kid);
  if (!jwk || header.alg !== 'RS256') return null;
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlBytes(s), new TextEncoder().encode(`${h}.${p}`));
  return ok ? { email: payload.email } : null;
}

// ---------- read-only token from the GitHub App installation ----------

let installTok: { token: string; until: number } | null = null;

async function installationToken(env: Env): Promise<string> {
  if (installTok && installTok.until > Date.now()) return installTok.token;
  const jwt = await appJwt(env);
  const h = { Authorization: `Bearer ${jwt}`, Accept: 'application/vnd.github+json', 'User-Agent': 'design-bible-worker' };
  const inst = await fetch(`https://api.github.com/repos/${env.REPO_OWNER}/${env.REPO_NAME}/installation`, { headers: h });
  if (!inst.ok) throw new Error(`GitHub App is not installed on ${env.REPO_OWNER}/${env.REPO_NAME} (${inst.status})`);
  const { id } = (await inst.json()) as { id: number };
  const res = await fetch(`https://api.github.com/app/installations/${id}/access_tokens`, {
    method: 'POST', headers: { ...h, 'Content-Type': 'application/json' },
    // Narrow the token to this one repo, read-only, whatever the app itself may do.
    body: JSON.stringify({ repositories: [env.REPO_NAME], permissions: { contents: 'read', metadata: 'read' } }),
  });
  if (!res.ok) throw new Error(`Could not get a read-only GitHub token (${res.status}): ${(await res.text()).slice(0, 200)}`);
  const t = (await res.json()) as { token: string; expires_at: string };
  installTok = { token: t.token, until: Date.parse(t.expires_at) - 5 * 60e3 };
  return t.token;
}

/** App JWT signed with the private key; the client ID is accepted as the issuer. */
async function appJwt(env: Env): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const enc = (o: unknown) => b64url(new TextEncoder().encode(JSON.stringify(o)));
  const unsigned = `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc({ iat: now - 60, exp: now + 540, iss: env.GITHUB_CLIENT_ID.trim() })}`;
  const key = await crypto.subtle.importKey('pkcs8', pemToPkcs8(env.GITHUB_APP_PRIVATE_KEY!),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned)));
  return `${unsigned}.${b64url(sig)}`;
}

/** GitHub gives PKCS#1 ("BEGIN RSA PRIVATE KEY"); WebCrypto wants PKCS#8. Wrap it if needed. */
export function pemToPkcs8(pem: string): ArrayBuffer {
  const text = pem.replace(/\\n/g, '\n');
  const isPkcs1 = /BEGIN RSA PRIVATE KEY/.test(text);
  const b64 = text.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  if (!isPkcs1) return der.buffer;
  const len = (n: number) => n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : n < 0x10000 ? [0x82, n >> 8, n & 0xff] : [0x83, n >> 16, (n >> 8) & 0xff, n & 0xff];
  const tlv = (tag: number, body: number[]) => [tag, ...len(body.length), ...body];
  const version = [0x02, 0x01, 0x00];
  const algo = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  const out = tlv(0x30, [...version, ...algo, ...tlv(0x04, [...der])]);
  return new Uint8Array(out).buffer;
}

// ---------- helpers ----------

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}

function cookie(name: string, value: string, maxAge: number, url: URL) {
  return `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${url.protocol === 'https:' ? '; Secure' : ''}`;
}

function readCookie(req: Request, name: string): string | null {
  const c = req.headers.get('Cookie') ?? '';
  for (const part of c.split(/;\s*/)) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i) === name) return part.slice(i + 1);
  }
  return null;
}

function safeReturn(p: string) { return p.startsWith('/') && !p.startsWith('//') ? p : '/'; }
function randomHex(n: number) { return hex(crypto.getRandomValues(new Uint8Array(n))); }
function hex(buf: ArrayBuffer | Uint8Array) { return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join(''); }
function b64urlBytes(s: string) {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
function b64urlText(s: string) { return new TextDecoder().decode(b64urlBytes(s)); }
function b64url(bytes: Uint8Array) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function aesKey(env: Env) {
  const raw = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(env.SESSION_SECRET));
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
async function encrypt(env: Env, text: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(env), new TextEncoder().encode(text)));
  return `${b64url(iv)}.${b64url(ct)}`;
}
async function decrypt(env: Env, value: string) {
  const [iv, ct] = value.split('.');
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64urlBytes(iv) }, await aesKey(env), b64urlBytes(ct));
  return new TextDecoder().decode(pt);
}
