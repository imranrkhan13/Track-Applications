import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { evaluateEnv, keyKind, checkReachable, parseEnvFile, main } from '../scripts/check-env.mjs';

const PUBLISHABLE = 'sb_publishable_AbCdEf123456';
const SUPABASE_URL = 'https://abcdefghijkl.supabase.co';

function jwt(role) {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ iss: 'supabase', role })).toString('base64url');
    return `${header}.${payload}.signature`;
}

const SERVICE_JWT = jwt('service_role');
const ANON_JWT = jwt('anon');

// Run main() with stdout/stderr captured so the test output stays readable.
async function runMain(argv, base) {
    const lines = [];
    const write = (chunk) => { lines.push(String(chunk)); return true; };
    const originalOut = process.stdout.write;
    const originalErr = process.stderr.write;
    process.stdout.write = write;
    process.stderr.write = write;
    try {
        const code = await main(argv, base);
        return { code, text: lines.join('') };
    } finally {
        process.stdout.write = originalOut;
        process.stderr.write = originalErr;
    }
}

const emptyDir = mkdtempSync(join(tmpdir(), 'check-env-'));

// ---------------------------------------------------------------------------
// Key classification
// ---------------------------------------------------------------------------

test('keyKind: recognises publishable, secret and legacy JWT keys', () => {
    assert.equal(keyKind(PUBLISHABLE), 'publishable');
    assert.equal(keyKind('sb_secret_AbCdEf123456'), 'secret');
    assert.equal(keyKind(ANON_JWT), 'anon');
    assert.equal(keyKind(SERVICE_JWT), 'service-role');
    assert.equal(keyKind(''), 'missing');
    assert.equal(keyKind('not-a-key'), 'unknown');
});

test('parseEnvFile: handles export, quotes and trailing comments', () => {
    const parsed = parseEnvFile([
        '# comment',
        'export VITE_SUPABASE_URL=https://x.supabase.co',
        'VITE_SUPABASE_ANON_KEY="sb_publishable_1"',
        'PLAIN=value # trailing',
        'EMPTY=',
        'not a pair',
    ].join('\n'));
    assert.equal(parsed.VITE_SUPABASE_URL, 'https://x.supabase.co');
    assert.equal(parsed.VITE_SUPABASE_ANON_KEY, 'sb_publishable_1');
    assert.equal(parsed.PLAIN, 'value');
    assert.equal(parsed.EMPTY, '');
    assert.equal('not a pair' in parsed, false);
});

// ---------------------------------------------------------------------------
// Configuration evaluation
// ---------------------------------------------------------------------------

test('evaluateEnv: a publishable key and https URL pass', () => {
    const result = evaluateEnv({ VITE_SUPABASE_URL: SUPABASE_URL, VITE_SUPABASE_ANON_KEY: PUBLISHABLE });
    assert.equal(result.ok, true);
    assert.deepEqual(result.problems, []);
    assert.equal(result.keyKind, 'publishable');
});

test('evaluateEnv: a legacy anon JWT still passes', () => {
    const result = evaluateEnv({ VITE_SUPABASE_URL: SUPABASE_URL, VITE_SUPABASE_ANON_KEY: ANON_JWT });
    assert.equal(result.ok, true);
});

test('evaluateEnv: VITE_SUPABASE_PUBLISHABLE_KEY is accepted in place of the anon key', () => {
    const result = evaluateEnv({ VITE_SUPABASE_URL: SUPABASE_URL, VITE_SUPABASE_PUBLISHABLE_KEY: PUBLISHABLE });
    assert.equal(result.ok, true);
    assert.equal(result.keyVar, 'VITE_SUPABASE_PUBLISHABLE_KEY');
});

test('evaluateEnv: fails when the URL is missing', () => {
    const result = evaluateEnv({ VITE_SUPABASE_ANON_KEY: PUBLISHABLE });
    assert.equal(result.ok, false);
    assert.match(result.problems.join(' '), /VITE_SUPABASE_URL is not set/);
});

test('evaluateEnv: fails when the key is missing', () => {
    const result = evaluateEnv({ VITE_SUPABASE_URL: SUPABASE_URL });
    assert.equal(result.ok, false);
    assert.match(result.problems.join(' '), /Neither VITE_SUPABASE_ANON_KEY nor VITE_SUPABASE_PUBLISHABLE_KEY is set/);
});

test('evaluateEnv: rejects a service-role JWT used as the anon key', () => {
    const result = evaluateEnv({ VITE_SUPABASE_URL: SUPABASE_URL, VITE_SUPABASE_ANON_KEY: SERVICE_JWT });
    assert.equal(result.ok, false);
    assert.match(result.problems.join(' '), /service-role key/);
});

test('evaluateEnv: rejects a new-style secret key', () => {
    const result = evaluateEnv({ VITE_SUPABASE_URL: SUPABASE_URL, VITE_SUPABASE_ANON_KEY: 'sb_secret_AbCdEf123456' });
    assert.equal(result.ok, false);
    assert.match(result.problems.join(' '), /secret key/);
});

test('evaluateEnv: rejects a service-role variable in the client config', () => {
    const result = evaluateEnv({
        VITE_SUPABASE_URL: SUPABASE_URL,
        VITE_SUPABASE_ANON_KEY: PUBLISHABLE,
        VITE_SUPABASE_SERVICE_ROLE_KEY: SERVICE_JWT,
    });
    assert.equal(result.ok, false);
    assert.match(result.problems.join(' '), /VITE_SUPABASE_SERVICE_ROLE_KEY is set/);
});

test('evaluateEnv: rejects a secret key hidden in any other VITE_ variable', () => {
    const result = evaluateEnv({
        VITE_SUPABASE_URL: SUPABASE_URL,
        VITE_SUPABASE_ANON_KEY: PUBLISHABLE,
        VITE_LEAKED_KEY: 'sb_secret_AbCdEf123456',
    });
    assert.equal(result.ok, false);
    assert.match(result.problems.join(' '), /VITE_LEAKED_KEY contains a secret key/);
});

test('evaluateEnv: rejects a non-https URL but allows localhost', () => {
    const insecure = evaluateEnv({ VITE_SUPABASE_URL: 'http://abcdefghijkl.supabase.co', VITE_SUPABASE_ANON_KEY: PUBLISHABLE });
    assert.equal(insecure.ok, false);
    assert.match(insecure.problems.join(' '), /must use https/);
    const local = evaluateEnv({ VITE_SUPABASE_URL: 'http://localhost:54321', VITE_SUPABASE_ANON_KEY: PUBLISHABLE });
    assert.equal(local.ok, true);
});

test('evaluateEnv: rejects a value that is not a URL', () => {
    const result = evaluateEnv({ VITE_SUPABASE_URL: 'abcdefghijkl', VITE_SUPABASE_ANON_KEY: PUBLISHABLE });
    assert.equal(result.ok, false);
    assert.match(result.problems.join(' '), /not a valid http\(s\) URL/);
});

test('evaluateEnv: demo mode allows a build with no Supabase config', () => {
    const result = evaluateEnv({}, { allowDemo: true });
    assert.equal(result.ok, true);
    assert.equal(result.demo, true);
    assert.deepEqual(result.problems, []);
});

test('evaluateEnv: demo mode still rejects a service-role key', () => {
    const result = evaluateEnv({ VITE_SUPABASE_URL: SUPABASE_URL, VITE_SUPABASE_ANON_KEY: SERVICE_JWT }, { allowDemo: true });
    assert.equal(result.ok, false);
    assert.equal(result.demo, false);
    assert.match(result.problems.join(' '), /service-role key/);
});

test('evaluateEnv: demo mode still rejects a leaked VITE_ secret with no other config', () => {
    const result = evaluateEnv({ VITE_SOMETHING: 'sb_secret_AbCdEf123456' }, { allowDemo: true });
    assert.equal(result.ok, false);
    assert.match(result.problems.join(' '), /VITE_SOMETHING contains a secret key/);
});

test('evaluateEnv: demo mode still validates a URL that is present', () => {
    const result = evaluateEnv({ VITE_SUPABASE_URL: 'not-a-url' }, { allowDemo: true });
    assert.equal(result.ok, false);
    assert.match(result.problems.join(' '), /not a valid http\(s\) URL/);
});

// ---------------------------------------------------------------------------
// Reachability
// ---------------------------------------------------------------------------

test('checkReachable: a 2xx auth health response passes', async () => {
    const calls = [];
    const result = await checkReachable({ url: `${SUPABASE_URL}/`, key: PUBLISHABLE }, {
        request: async (target, options) => { calls.push({ target, options }); return { ok: true, status: 200 }; },
    });
    assert.equal(result.ok, true);
    assert.equal(result.target, `${SUPABASE_URL}/auth/v1/health`);
    assert.equal(calls[0].options.headers.apikey, PUBLISHABLE);
});

test('checkReachable: a non-2xx response fails with the status', async () => {
    const result = await checkReachable({ url: SUPABASE_URL, key: PUBLISHABLE }, {
        request: async () => ({ ok: false, status: 503 }),
    });
    assert.equal(result.ok, false);
    assert.match(result.detail, /503/);
});

test('checkReachable: a network error fails with the reason', async () => {
    const result = await checkReachable({ url: SUPABASE_URL, key: PUBLISHABLE }, {
        request: async () => { throw new Error('getaddrinfo ENOTFOUND abcdefghijkl.supabase.co'); },
    });
    assert.equal(result.ok, false);
    assert.match(result.detail, /ENOTFOUND/);
});

test('checkReachable: keeps the DNS reason fetch() hides on cause', async () => {
    const result = await checkReachable({ url: SUPABASE_URL, key: PUBLISHABLE }, {
        request: async () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } }); },
    });
    assert.equal(result.ok, false);
    assert.match(result.detail, /fetch failed: ENOTFOUND/);
});

// ---------------------------------------------------------------------------
// CLI exit codes
// ---------------------------------------------------------------------------

test('main: exits 1 when the config is missing', async () => {
    const { code, text } = await runMain(['--dir', emptyDir], {});
    assert.equal(code, 1);
    assert.match(text, /check:env failed/);
});

test('main: exits 1 on a service-role key', async () => {
    const { code, text } = await runMain(['--dir', emptyDir, '--skip-network'], {
        VITE_SUPABASE_URL: SUPABASE_URL,
        VITE_SUPABASE_ANON_KEY: SERVICE_JWT,
    });
    assert.equal(code, 1);
    assert.match(text, /service-role/);
});

test('main: exits 0 for a labelled demo build and says so', async () => {
    const { code, text } = await runMain(['--dir', emptyDir], { CHECK_ENV_ALLOW_DEMO: '1' });
    assert.equal(code, 0);
    assert.match(text, /\(demo build allowed\)/);
    assert.match(text, /this build runs in demo mode/);
});

test('main: a demo build still fails on a service-role key', async () => {
    const { code, text } = await runMain(['--dir', emptyDir], {
        VITE_SUPABASE_URL: SUPABASE_URL,
        VITE_SUPABASE_ANON_KEY: SERVICE_JWT,
        CHECK_ENV_ALLOW_DEMO: '1',
    });
    assert.equal(code, 1);
    assert.match(text, /service-role/);
});

test('main: exits 0 and skips the network check when asked', async () => {
    const { code, text } = await runMain(['--dir', emptyDir], {
        VITE_SUPABASE_URL: SUPABASE_URL,
        VITE_SUPABASE_ANON_KEY: PUBLISHABLE,
        CHECK_ENV_SKIP_NETWORK: '1',
    });
    assert.equal(code, 0);
    assert.match(text, /skip {2}public auth endpoint check/);
});
