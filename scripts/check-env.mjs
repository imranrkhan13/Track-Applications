#!/usr/bin/env node
// Build-time gate for the public Supabase configuration.
// Runs before vite build (npm run build). It fails when the client URL or key is
// missing, when a service-role or secret key would ship to the browser, or when
// the public auth endpoint cannot be reached.
// Offline builds skip only the network step: --skip-network or CHECK_ENV_SKIP_NETWORK=1.
// A deliberate demo build opts out of the presence check only:
// CHECK_ENV_ALLOW_DEMO=1 (or --allow-demo). A service-role or secret key in the
// client config still fails a demo build.

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const URL_VARS = ['VITE_SUPABASE_URL'];
const KEY_VARS = ['VITE_SUPABASE_ANON_KEY', 'VITE_SUPABASE_PUBLISHABLE_KEY'];
const SECRET_VARS = ['VITE_SUPABASE_SERVICE_ROLE_KEY', 'VITE_SUPABASE_SERVICE_KEY', 'VITE_SUPABASE_SECRET_KEY'];
// Same order Vite loads them, so the gate sees what the build will see.
const ENV_FILES = ['.env', '.env.local', '.env.production', '.env.production.local'];
const AUTH_HEALTH_PATH = '/auth/v1/health';
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

// Parse one .env file into KEY -> value, handling export, quotes and comments.
export function parseEnvFile(text) {
    const out = {};
    for (const rawLine of String(text).split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const withoutExport = line.startsWith('export ') ? line.slice(7).trim() : line;
        const eq = withoutExport.indexOf('=');
        if (eq <= 0) continue;
        const name = withoutExport.slice(0, eq).trim();
        let value = withoutExport.slice(eq + 1).trim();
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
            value = value.slice(1, -1);
        } else {
            const hash = value.indexOf(' #');
            if (hash >= 0) value = value.slice(0, hash).trim();
        }
        out[name] = value;
    }
    return out;
}

// Environment the build will actually see: .env files first, real env on top.
export function loadEnv(dir = process.cwd(), base = process.env) {
    const merged = {};
    for (const file of ENV_FILES) {
        const path = join(dir, file);
        if (existsSync(path)) Object.assign(merged, parseEnvFile(readFileSync(path, 'utf8')));
    }
    for (const [name, value] of Object.entries(base)) {
        if (typeof value === 'string' && value !== '') merged[name] = value;
    }
    return merged;
}

// Role claim of a Supabase legacy JWT key, or null when the value is not a JWT.
function jwtRole(token) {
    const parts = String(token).split('.');
    if (parts.length !== 3) return null;
    try {
        const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
        return typeof payload.role === 'string' ? payload.role : null;
    } catch {
        return null;
    }
}

// Classify a Supabase key: publishable, anon, secret, service-role or unknown.
export function keyKind(key) {
    const value = String(key || '').trim();
    if (!value) return 'missing';
    if (value.startsWith('sb_secret_')) return 'secret';
    if (value.startsWith('sb_publishable_')) return 'publishable';
    const role = jwtRole(value);
    if (role === 'service_role') return 'service-role';
    if (role) return role;
    return 'unknown';
}

function isClientSecret(kind) {
    return kind === 'secret' || kind === 'service-role';
}

// Pure check of the client configuration. No files, no network.
// allowDemo relaxes the presence checks for a labelled demo build. It never
// relaxes the secret checks: a service-role key must fail a demo build too.
export function evaluateEnv(env, { allowDemo = false } = {}) {
    const problems = new Set();

    const url = String(env.VITE_SUPABASE_URL || '').trim();
    if (!url) {
        if (!allowDemo) problems.add(`${URL_VARS[0]} is not set. Add it to .env or the build environment, or set CHECK_ENV_ALLOW_DEMO=1 for a demo build.`);
    } else {
        let parsed = null;
        try { parsed = new URL(url); } catch { /* reported below */ }
        if (!parsed || !['http:', 'https:'].includes(parsed.protocol)) {
            problems.add(`${URL_VARS[0]} is not a valid http(s) URL: ${url}`);
        } else if (parsed.protocol !== 'https:' && !LOCAL_HOSTS.has(parsed.hostname)) {
            problems.add(`${URL_VARS[0]} must use https (got ${parsed.protocol}//${parsed.hostname}).`);
        }
    }

    const keyVar = KEY_VARS.find(name => String(env[name] || '').trim());
    const key = keyVar ? String(env[keyVar]).trim() : '';
    const kind = keyKind(key);
    if (!key) {
        if (!allowDemo) problems.add(`Neither ${KEY_VARS.join(' nor ')} is set. The browser needs the publishable (anon) key, or set CHECK_ENV_ALLOW_DEMO=1 for a demo build.`);
    } else if (isClientSecret(kind)) {
        problems.add(`${keyVar} holds a ${kind} key. Service-role and secret keys bypass row-level security and must never be exposed to the browser; use the publishable (anon) key.`);
    }

    const reported = new Set([keyVar].filter(Boolean));
    for (const name of SECRET_VARS) {
        if (!String(env[name] || '').trim()) continue;
        problems.add(`${name} is set. Every VITE_ variable is public in the bundle; keep secret keys on the server only.`);
        reported.add(name);
    }

    for (const [name, value] of Object.entries(env)) {
        if (!name.startsWith('VITE_') || reported.has(name) || typeof value !== 'string') continue;
        if (isClientSecret(keyKind(value))) {
            problems.add(`${name} contains a ${keyKind(value)} key. Every VITE_ variable is public in the bundle.`);
        }
    }

    const demo = allowDemo && !url && !key;
    return { ok: problems.size === 0, problems: [...problems], url, key, keyVar: keyVar || null, keyKind: kind, demo };
}

// GET the public auth health endpoint with the publishable key.
export async function checkReachable(config, { request = fetch, timeoutMs = 5000 } = {}) {
    const target = `${String(config.url).replace(/\/+$/, '')}${AUTH_HEALTH_PATH}`;
    try {
        const response = await request(target, {
            method: 'GET',
            headers: { apikey: config.key },
            signal: AbortSignal.timeout(timeoutMs),
        });
        return { ok: Boolean(response.ok), target, detail: `HTTP ${response.status}` };
    } catch (e) {
        // fetch() reports DNS and TLS failures as "fetch failed" and puts the
        // useful reason on cause, so keep both.
        const cause = e?.cause?.code || e?.cause?.message;
        const detail = e?.name === 'TimeoutError'
            ? `no response within ${timeoutMs}ms`
            : [e?.message || 'request failed', cause].filter(Boolean).join(': ');
        return { ok: false, target, detail };
    }
}

function valueAfter(argv, flag) {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : null;
}

function describeKey(kind) {
    if (kind === 'publishable') return 'publishable key';
    if (kind === 'anon') return 'legacy anon JWT';
    if (kind === 'missing') return 'missing';
    return `${kind} key`;
}

export async function main(argv = process.argv.slice(2), base = process.env) {
    const dir = resolve(valueAfter(argv, '--dir') || process.cwd());
    const skipNetwork = argv.includes('--skip-network') || /^(1|true|yes)$/i.test(String(base.CHECK_ENV_SKIP_NETWORK || ''));
    const allowDemo = argv.includes('--allow-demo') || /^(1|true|yes)$/i.test(String(base.CHECK_ENV_ALLOW_DEMO || ''));
    const env = loadEnv(dir, base);
    const result = evaluateEnv(env, { allowDemo });
    const log = (line) => process.stdout.write(`${line}\n`);
    const fail = (line) => process.stderr.write(`${line}\n`);

    log(`check:env  ${dir}${allowDemo ? '  (demo build allowed)' : ''}`);

    if (!result.ok) {
        for (const problem of result.problems) fail(`  fail  ${problem}`);
        fail(`check:env failed: ${result.problems.length} problem${result.problems.length === 1 ? '' : 's'}. The build stopped before vite build.`);
        return 1;
    }

    if (result.demo) {
        log('  demo  VITE_SUPABASE_URL and the publishable key are not set; this build runs in demo mode.');
        log('  demo  no service-role or secret key in the client config');
        return 0;
    }

    log(`  ok    ${URL_VARS[0]} = ${result.url}`);
    log(`  ok    ${result.keyVar} = ${describeKey(result.keyKind)}`);
    log('  ok    no service-role or secret key in the client config');

    if (skipNetwork) {
        log('  skip  public auth endpoint check (skipped by --skip-network / CHECK_ENV_SKIP_NETWORK)');
        return 0;
    }

    const reach = await checkReachable(result);
    if (!reach.ok) {
        fail(`  fail  public auth endpoint unreachable: ${reach.target} (${reach.detail}). Fix the Supabase URL, or run with --skip-network for an offline build.`);
        fail('check:env failed: the build stopped before vite build.');
        return 1;
    }
    log(`  ok    public auth endpoint reachable (${reach.target}, ${reach.detail})`);
    return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    main().then(code => process.exit(code), (e) => {
        process.stderr.write(`check:env crashed: ${e?.message || e}\n`);
        process.exit(1);
    });
}
