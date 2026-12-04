#!/usr/bin/env node
/**
 * Sets up a Game Bible site end to end: run `npm run setup` from worker/.
 *
 *   1. Asks for the site's address, the content repo and who may get in.
 *   2. Creates the GitHub App from a manifest (you click Create on GitHub), then waits for you
 *      to install it on the content repo.
 *   3. Sets up Cloudflare Access with an API token: the team, the One-time PIN login method, the
 *      Access application and its policy.
 *   4. Signs in to Cloudflare with wrangler, creates the R2 bucket, fills in wrangler.toml,
 *      deploys, and stores the secrets.
 *
 * Progress is kept in worker/.setup-state.json (it holds secrets: it's git-ignored, readable only
 * by you, and deleted when setup finishes), so running it again picks up where it stopped.
 *
 * For testing, these environment variables point it at stand-ins: GB_GITHUB_WEB, GB_GITHUB_API,
 * GB_CF_API, GB_WRANGLER (a command run instead of `npx wrangler`), GB_DEPLOY (instead of
 * `npm run deploy`), GB_NO_BROWSER=1 (print links instead of opening them), GB_ANSWERS (a JSON
 * file of answers to the questions, in order), GB_POLL_MS.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const GH_WEB = process.env.GB_GITHUB_WEB ?? 'https://github.com';
const GH_API = process.env.GB_GITHUB_API ?? 'https://api.github.com';
const CF_API = process.env.GB_CF_API ?? 'https://api.cloudflare.com/client/v4';
const POLL_MS = Number(process.env.GB_POLL_MS ?? 4000);
const WIN = process.platform === 'win32';

const workerDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const appDir = path.resolve(workerDir, '../app');
const tomlPath = path.join(workerDir, 'wrangler.toml');
const statePath = path.join(workerDir, '.setup-state.json');

// ---------- small helpers ----------

const c = { bold: (s) => `\x1b[1m${s}\x1b[0m`, dim: (s) => `\x1b[2m${s}\x1b[0m`, green: (s) => `\x1b[32m${s}\x1b[0m`, red: (s) => `\x1b[31m${s}\x1b[0m`, yellow: (s) => `\x1b[33m${s}\x1b[0m` };
const say = (s = '') => console.log(s);
const ok = (s) => say(`${c.green('✓')} ${s}`);
const warn = (s) => say(`${c.yellow('!')} ${s}`);
class Stop extends Error {}
const stop = (msg) => { throw new Stop(msg); };

let state = {};
function load() { try { state = JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { state = {}; } }
function save() { fs.writeFileSync(statePath, JSON.stringify(state, null, 2), { mode: 0o600 }); }

const scripted = process.env.GB_ANSWERS ? JSON.parse(fs.readFileSync(process.env.GB_ANSWERS, 'utf8')) : null;
let rl = null;
async function ask(question, def = '') {
  const label = `${question}${def ? c.dim(` (${def})`) : ''}: `;
  if (scripted) {
    const a = scripted.shift() ?? '';
    say(label + a);
    return a.trim() || def;
  }
  rl ??= readline.createInterface({ input: process.stdin, output: process.stdout });
  return (await rl.question(label)).trim() || def;
}
async function confirm(question, def = true) {
  const a = (await ask(`${question} ${def ? '[Y/n]' : '[y/N]'}`)).toLowerCase();
  return a ? a.startsWith('y') : def;
}
const pause = (msg) => ask(`${msg} — press Enter to continue`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function openBrowser(url) {
  say(`  ${c.dim('Opening')} ${url}`);
  if (process.env.GB_NO_BROWSER) return;
  const cmd = process.platform === 'darwin' ? ['open', [url]] : WIN ? ['cmd', ['/c', 'start', '', url.replace(/&/g, '^&')]] : ['xdg-open', [url]];
  try { spawn(cmd[0], cmd[1], { stdio: 'ignore', detached: true }).unref(); } catch { /* the link is printed above */ }
}

/** Runs a command. `show` streams its output as well as capturing it. */
function run(cmd, args, { cwd = workerDir, input, show = false, env } = {}) {
  // On Windows the command runs through the shell (for npx.cmd), so quote anything with spaces,
  // such as a temp path under "C:\Users\First Last".
  if (WIN) args = args.map((a) => (/[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a));
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { cwd, shell: WIN, env: { ...process.env, ...env }, stdio: [input === undefined ? 'inherit' : 'pipe', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; if (show) process.stdout.write(d); });
    p.stderr.on('data', (d) => { out += d; if (show) process.stderr.write(d); });
    if (input !== undefined) { p.stdin.write(input); p.stdin.end(); }
    p.on('error', (e) => resolve({ code: 1, out: String(e) }));
    p.on('close', (code) => resolve({ code, out }));
  });
}

function wrangler(args, opts = {}) {
  const env = { ...opts.env, ...(state.cf?.account ? { CLOUDFLARE_ACCOUNT_ID: state.cf.account } : {}) };
  if (process.env.GB_WRANGLER) { const [cmd, ...pre] = process.env.GB_WRANGLER.split(' '); return run(cmd, [...pre, ...args], { ...opts, env }); }
  return run('npx', ['wrangler', ...args], { ...opts, env });
}

async function jsonFetch(url, init = {}) {
  const res = await fetch(url, init);
  const text = await res.text();
  let body; try { body = JSON.parse(text); } catch { body = { raw: text }; }
  return { status: res.status, ok: res.ok, body };
}

// ---------- step 1: questions ----------

async function questions() {
  say(c.bold('\nAbout your site'));
  if (!state.site) {
    const site = (await ask('Address for the site, on a domain already in your Cloudflare account', 'bible.example.com')).replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase();
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(site) || site === 'bible.example.com') stop('That doesn\'t look like a real address, e.g. bible.mystudio.com.');
    state.site = site;
  }
  if (!state.repo) {
    const r = (await ask('GitHub repo for your bibles, as owner/name (create it first: private, with a README)')).replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '');
    const m = /^([\w.-]+)\/([\w.-]+)$/.exec(r);
    if (!m) stop('Give the repo as owner/name, e.g. mystudio/game-bibles.');
    state.owner = m[1]; state.repo = m[2];
    state.branch = await ask('Branch', 'main');
  }
  if (!state.who) {
    say(c.dim('  Who may visit the site: email addresses, and/or @domain for everyone at a domain (e.g. @mystudio.com).'));
    const list = (await ask('People allowed in, separated by commas')).split(/[,\s]+/).filter(Boolean);
    const emails = list.filter((x) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x));
    const domains = list.filter((x) => /^@[^@\s]+\.[^@\s]+$/.test(x)).map((x) => x.slice(1));
    if (!emails.length && !domains.length) stop('Add at least one email address or @domain.');
    state.who = { emails, domains };
    state.readers = await confirm('Let people who don\'t use GitHub read (but not edit) the site?', true);
  }
  save();
  ok(`Site ${c.bold(state.site)}, bibles in ${c.bold(`${state.owner}/${state.repo}`)} (${state.branch})`);
}

// ---------- step 2: GitHub App ----------

async function githubApp() {
  say(c.bold('\nGitHub App (sign-in and saving)'));
  if (state.github?.client_id) { ok(`Using the GitHub App you created: ${state.github.html_url}`); return; }
  const org = await ask('Create the app under your own GitHub account, or an organization? Enter an organization name, or press Enter for your account');
  const stateToken = crypto.randomBytes(16).toString('hex');
  let resolveCode;
  const gotCode = new Promise((r) => { resolveCode = r; });
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    if (u.pathname === '/') {
      const manifest = {
        name: `${state.site.split('.').slice(-2)[0]} game bible`.slice(0, 34),
        url: `https://${state.site}`,
        description: 'Sign-in and saving for a Game Bible site.',
        hook_attributes: { url: `https://${state.site}/`, active: false },
        redirect_url: `http://127.0.0.1:${server.address().port}/created`,
        callback_urls: [`https://${state.site}/auth/callback`],
        public: true,
        default_permissions: { contents: 'write', metadata: 'read' },
        default_events: [],
        request_oauth_on_install: false,
        setup_on_update: false,
      };
      const action = org ? `${GH_WEB}/organizations/${encodeURIComponent(org)}/settings/apps/new` : `${GH_WEB}/settings/apps/new`;
      const esc = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><meta charset="utf-8"><title>Create the GitHub App</title>
<body style="font:16px system-ui;margin:3em">
<form id="f" method="post" action="${esc(action)}?state=${stateToken}">
<input type="hidden" name="manifest" value="${esc(JSON.stringify(manifest))}">
<p>Taking you to GitHub to create the app… <button>Continue</button></p></form>
<script>document.getElementById('f').submit()</script>`);
    } else if (u.pathname === '/created') {
      const fine = u.searchParams.get('state') === stateToken && u.searchParams.get('code');
      res.writeHead(fine ? 200 : 400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><meta charset="utf-8"><body style="font:16px system-ui;margin:3em">${fine ? 'GitHub App created. You can close this tab and go back to the terminal.' : 'Something went wrong; go back to the terminal.'}`);
      if (fine) resolveCode(u.searchParams.get('code'));
    } else { res.writeHead(404); res.end(); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  say('  Your browser will open GitHub with every setting filled in. Check the name (it must be unique on GitHub), then click');
  say(`  ${c.bold('Create GitHub App')}.`);
  openBrowser(`http://127.0.0.1:${server.address().port}/`);
  const code = await gotCode;
  server.close();
  const r = await jsonFetch(`${GH_API}/app-manifests/${code}/conversions`, { method: 'POST', headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'game-bible-setup' } });
  if (!r.ok) stop(`GitHub didn't hand over the app's keys (${r.status}): ${r.body.message ?? ''}. Run setup again.`);
  const { id, slug, client_id, client_secret, pem, html_url } = r.body;
  state.github = { id, slug, client_id, client_secret, pem, html_url };
  save();
  ok(`Created ${c.bold(slug)}`);
}

/** A short-lived JWT for calling GitHub as the app. */
function appJwt() {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iat: now - 60, exp: now + 540, iss: String(state.github.client_id) })}`;
  return `${body}.${crypto.sign('RSA-SHA256', Buffer.from(body), state.github.pem).toString('base64url')}`;
}

async function asApp(p, init = {}) {
  return jsonFetch(`${GH_API}${p}`, { ...init, headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'game-bible-setup', Authorization: `Bearer ${appJwt()}`, ...init.headers } });
}

async function installApp() {
  if (state.installed) { ok(`Installed on ${state.owner}/${state.repo}`); return; }
  const full = `${state.owner}/${state.repo}`;
  say(`  Now install the app on ${c.bold(full)}: choose ${c.bold('Only select repositories')}, pick ${full}, and click Install.`);
  openBrowser(`${state.github.html_url}/installations/new`);
  let told = '';
  for (let i = 0; ; i++) {
    const inst = await asApp('/app/installations');
    const mine = Array.isArray(inst.body) ? inst.body.find((x) => x.account?.login?.toLowerCase() === state.owner.toLowerCase()) : null;
    if (mine) {
      const tok = await asApp(`/app/installations/${mine.id}/access_tokens`, { method: 'POST' });
      const repos = tok.ok ? await jsonFetch(`${GH_API}/installation/repositories?per_page=100`, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'game-bible-setup', Authorization: `Bearer ${tok.body.token}` } }) : null;
      const has = repos?.body?.repositories?.some((x) => x.full_name?.toLowerCase() === full.toLowerCase());
      if (has) {
        const br = await jsonFetch(`${GH_API}/repos/${full}/branches/${encodeURIComponent(state.branch)}`, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'game-bible-setup', Authorization: `Bearer ${tok.body.token}` } });
        if (br.ok) break;
        const m = `The repo has no "${state.branch}" branch yet. Add a README to it on GitHub (or push a first commit); waiting…`;
        if (told !== m) { warn(m); told = m; }
      } else {
        const m = `The app is installed for ${state.owner} but can't see ${full}. Open its installation settings on GitHub and add the repo (create it first if needed); waiting…`;
        if (told !== m) { warn(m); told = m; }
      }
    } else if (i && i % 15 === 0) say(c.dim(`  Still waiting for the app to be installed on ${state.owner}…`));
    await sleep(POLL_MS);
  }
  state.installed = true;
  save();
  ok(`Installed on ${full}`);
}

// ---------- step 3: Cloudflare Access ----------

async function cf(p, init = {}) {
  const r = await jsonFetch(`${CF_API}${p}`, { ...init, headers: { Authorization: `Bearer ${state.cfToken}`, 'Content-Type': 'application/json', ...init.headers } });
  return { ...r, errors: (r.body.errors ?? []).map((e) => `${e.message} (${e.code})`).join('; ') };
}

async function cloudflareAccess() {
  say(c.bold('\nCloudflare Access (who may visit)'));
  if (state.cf?.aud) { ok(`Access application ready (team ${state.cf.team})`); return; }
  if (!state.cfToken) {
    say('  Setup needs a Cloudflare API token for this part. Create one on the page that opens:');
    say(`    ${c.bold('Create Token')} → ${c.bold('Create Custom Token')}, any name, and these ${c.bold('Account')} permissions:`);
    say('      • Access: Apps and Policies — Edit');
    say('      • Access: Organizations, Identity Providers, and Groups — Edit');
    say('    Account Resources: your account. Then Continue → Create Token, and copy it.');
    openBrowser('https://dash.cloudflare.com/profile/api-tokens');
    state.cfToken = await ask('Paste the token');
    if (!state.cfToken) stop('No token given.');
  }
  const accts = await cf('/accounts?per_page=50');
  if (!accts.ok || !accts.body.result?.length) { delete state.cfToken; save(); stop(`Cloudflare didn't accept that token: ${accts.errors || accts.status}. Run setup again with a new one.`); }
  let acct = accts.body.result[0];
  if (accts.body.result.length > 1) {
    accts.body.result.forEach((a, i) => say(`    ${i + 1}. ${a.name}`));
    acct = accts.body.result[Number(await ask('Which Cloudflare account', '1')) - 1] ?? acct;
  }
  state.cf = { account: acct.id };
  save();

  // The Zero Trust team (organization)
  let org = await cf(`/accounts/${acct.id}/access/organizations`);
  let team = org.ok ? org.body.result?.auth_domain : null;
  if (!team) {
    const name = (await ask('Pick a Zero Trust team name (becomes <name>.cloudflareaccess.com)', state.site.split('.').slice(-2, -1)[0])).toLowerCase().replace(/[^a-z0-9-]/g, '');
    org = await cf(`/accounts/${acct.id}/access/organizations`, { method: 'POST', body: JSON.stringify({ name, auth_domain: `${name}.cloudflareaccess.com` }) });
    if (!org.ok) stop(`Couldn't create the Zero Trust team: ${org.errors}. Open https://one.dash.cloudflare.com once, choose a team name and the Free plan, then run setup again.`);
    team = org.body.result.auth_domain;
  }
  state.cf.team = team;
  ok(`Zero Trust team ${team}`);

  // A way to log in that works for anyone: a code by email
  const idps = await cf(`/accounts/${acct.id}/access/identity_providers`);
  if (!idps.ok) stop(`Couldn't read login methods: ${idps.errors}`);
  if (!idps.body.result.some((p) => p.type === 'onetimepin')) {
    const r = await cf(`/accounts/${acct.id}/access/identity_providers`, { method: 'POST', body: JSON.stringify({ name: 'One-time PIN', type: 'onetimepin', config: {} }) });
    if (!r.ok) stop(`Couldn't add the One-time PIN login method: ${r.errors}`);
    ok('Added the One-time PIN login method (a code sent by email)');
  } else ok('One-time PIN login method is on');

  // The Access application for the site, and who it lets in
  const apps = await cf(`/accounts/${acct.id}/access/apps?per_page=100`);
  if (!apps.ok) stop(`Couldn't read Access applications: ${apps.errors}`);
  let app = apps.body.result.find((a) => a.domain?.replace(/\/.*$/, '') === state.site);
  if (app) ok(`Using the existing Access application for ${state.site} (its policies are left as they are)`);
  else {
    const made = await cf(`/accounts/${acct.id}/access/apps`, { method: 'POST', body: JSON.stringify({ name: `Game Bible (${state.site})`, domain: state.site, type: 'self_hosted', session_duration: '720h', app_launcher_visible: false }) });
    if (!made.ok) stop(`Couldn't create the Access application: ${made.errors}`);
    app = made.body.result;
    const include = [...state.who.emails.map((email) => ({ email: { email } })), ...state.who.domains.map((domain) => ({ email_domain: { domain } }))];
    const pol = await cf(`/accounts/${acct.id}/access/apps/${app.id}/policies`, { method: 'POST', body: JSON.stringify({ name: 'People allowed in', decision: 'allow', include, precedence: 1 }) });
    if (!pol.ok) stop(`Created the Access application but couldn't add its policy: ${pol.errors}. Add one in the Zero Trust dashboard, or delete the application and run setup again.`);
    ok(`Access application created; it lets in ${[...state.who.emails, ...state.who.domains.map((d) => `anyone @${d}`)].join(', ')}`);
  }
  state.cf.aud = app.aud;
  save();
}

// ---------- step 4: Cloudflare Worker ----------

function setToml(text, key, value) {
  const re = new RegExp(`^(${key}\\s*=\\s*)"[^"]*"`, 'm');
  if (!re.test(text)) stop(`wrangler.toml has no ${key} line; restore it from the repo and run setup again.`);
  return text.replace(re, `$1${JSON.stringify(value)}`);
}

function writeToml() {
  let t = fs.readFileSync(tomlPath, 'utf8');
  t = t.replace(/^routes\s*=.*$/m, `routes = [{ pattern = ${JSON.stringify(state.site)}, custom_domain = true }]`);
  t = setToml(t, 'REPO_OWNER', state.owner);
  t = setToml(t, 'REPO_NAME', state.repo);
  t = setToml(t, 'REPO_BRANCH', state.branch);
  t = setToml(t, 'ACCESS_TEAM_DOMAIN', state.cf.team);
  t = setToml(t, 'ACCESS_AUD', state.cf.aud);
  if (state.noR2) t = t.replace(/^\[\[r2_buckets\]\]\nbinding = "MEDIA"\nbucket_name = "[^"]*"\n/m, '# Large media (R2) is off; to turn it on, create a bucket and add:\n# [[r2_buckets]]\n# binding = "MEDIA"\n# bucket_name = "game-bible-media"\n');
  fs.writeFileSync(tomlPath, t);
}

async function worker() {
  say(c.bold('\nCloudflare Worker (the site itself)'));
  const who = await wrangler(['whoami']);
  if (/not authenticated|not logged in|login/i.test(who.out) && !/You are logged in/i.test(who.out)) {
    say('  Signing in to Cloudflare in your browser…');
    const l = await wrangler(['login'], { show: true });
    if (l.code) stop('Cloudflare sign-in didn\'t finish. Run setup again.');
  }
  ok('Signed in to Cloudflare');

  for (const dir of [appDir, workerDir]) {
    if (!fs.existsSync(path.join(dir, 'node_modules'))) {
      say(`  Installing packages in ${path.basename(dir)}/…`);
      const r = await run('npm', ['install'], { cwd: dir, show: true });
      if (r.code) stop(`npm install failed in ${dir}.`);
    }
  }

  if (!state.r2 && !state.noR2) {
    const bucket = /bucket_name\s*=\s*"([^"]+)"/.exec(fs.readFileSync(tomlPath, 'utf8'))?.[1] ?? 'game-bible-media';
    const r = await wrangler(['r2', 'bucket', 'create', bucket]);
    if (r.code === 0 || /already exists|already own/i.test(r.out)) { state.r2 = true; ok(`R2 bucket ${bucket} for large media`); }
    else {
      warn(`Couldn't create the R2 bucket for large media:\n${c.dim(r.out.trim().split('\n').slice(-3).join('\n'))}`);
      say('  R2 may need turning on once in the Cloudflare dashboard (R2 → Get started). Files under 10 MB work without it.');
      if (await confirm('Carry on without large media? (You can add it later.)', true)) state.noR2 = true;
      else stop('Turn R2 on in the dashboard, then run setup again.');
    }
    save();
  }

  writeToml();
  ok('Filled in wrangler.toml');

  say('  Building and deploying (about a minute)…');
  const d = process.env.GB_DEPLOY ? await run(process.env.GB_DEPLOY.split(' ')[0], process.env.GB_DEPLOY.split(' ').slice(1), { show: true, env: { CLOUDFLARE_ACCOUNT_ID: state.cf.account } })
    : await run('npm', ['run', 'deploy'], { show: true, env: { CLOUDFLARE_ACCOUNT_ID: state.cf.account } });
  if (d.code) {
    if (/zone|could not find|not found.*domain|custom domain/i.test(d.out)) stop(`Deploying failed: ${state.site}'s domain doesn't seem to be on this Cloudflare account yet. Add it (Add a domain, then set the nameservers at your registrar), wait until Cloudflare says it's active, and run setup again.`);
    stop('Deploying failed; the error is above. Fix it and run setup again: finished steps are skipped.');
  }
  ok('Deployed');

  const secrets = {
    GITHUB_CLIENT_ID: state.github.client_id,
    GITHUB_CLIENT_SECRET: state.github.client_secret,
    SESSION_SECRET: state.sessionSecret ??= crypto.randomBytes(32).toString('hex'),
    ...(state.readers ? { GITHUB_APP_PRIVATE_KEY: state.github.pem } : {}),
  };
  save();
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gb-')), 'secrets.json');
  fs.writeFileSync(file, JSON.stringify(secrets), { mode: 0o600 });
  const s = await wrangler(['secret', 'bulk', file]);
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
  if (s.code) stop(`Couldn't store the secrets:\n${s.out.trim()}\nRun setup again.`);
  ok(`Stored ${Object.keys(secrets).length} secrets`);
}

async function check() {
  try {
    const res = await fetch(`https://${state.site}/`, { redirect: 'manual' });
    const loc = res.headers.get('location') ?? '';
    if (res.status >= 300 && res.status < 400 && /cloudflareaccess\.com/.test(loc)) ok(`${state.site} is up and behind Cloudflare Access`);
    else warn(`${state.site} answered with ${res.status}; a new address can take a few minutes to work.`);
  } catch { warn(`${state.site} isn't reachable yet; a new address can take a few minutes to work.`); }
}

// ---------- main ----------

async function main() {
  say(c.bold('Game Bible setup'));
  say(c.dim('Takes about five minutes. You can stop at any point and run it again to carry on.'));
  load();
  await questions();
  await githubApp();
  await installApp();
  await cloudflareAccess();
  await worker();
  await check();
  const site = state.site, repo = `${state.owner}/${state.repo}`;
  fs.rmSync(statePath, { force: true });
  say(c.bold('\nDone.'));
  say(`  Open ${c.bold(`https://${site}`)}: log in with your email code, then sign in with GitHub.`);
  say(`  To let someone edit, add their email to the Access policy (or use an @domain) and invite their GitHub account to ${repo}.`);
  say(`  Commit the updated worker/wrangler.toml so future deploys keep these settings.`);
}

main().then(() => { rl?.close(); }, (e) => {
  rl?.close();
  if (e instanceof Stop) { say(`\n${c.red('Stopped:')} ${e.message}`); process.exit(1); }
  console.error(e);
  say(`\n${c.red('Setup hit an unexpected error.')} Run it again to carry on from where it stopped.`);
  process.exit(1);
});
