// Checks that API keys stay private and that only the owner can change a listing.
// Runs the real server against mock services, so it never touches a real database or wallet.
import assert from 'assert/strict';
import { ethers } from 'ethers';
import { aiCalls, db, ens, freePort, startMockAi, startMockEnsRpc, startMockSupabase } from './mockServices';

const owner = ethers.Wallet.createRandom();
const stranger = ethers.Wallet.createRandom();
const PLATFORM_KEY = 'dummy-key-platform-0000';
const SECRETS = ['dummy-key-owner-1111', 'dummy-key-stranger-2222', 'dummy-key-new-3333', PLATFORM_KEY];

let base = '';
let failed = 0;

async function check(name: string, run: () => Promise<void>) {
  try {
    await run();
    console.log(`  PASS  ${name}`);
  } catch (e: any) {
    failed++;
    console.log(`  FAIL  ${name}\n        ${e.message}`);
  }
}

/** Every response in this script goes through here, so each one is checked for keys. */
async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  for (const secret of SECRETS) assert.ok(!text.includes(secret), `${method} ${path} returned an API key`);
  return { status: r.status, body: JSON.parse(text) };
}

async function sign(
  wallet: ethers.HDNodeWallet, action: string, proxy: { id: string; ens_name: string }, details: unknown, ageMs = 0
) {
  const time = new Date(Date.now() - ageMs).toISOString();
  const message =
    `ChainAgent Marketplace\n\nAction: ${action}\nListing: ${proxy.ens_name}\nListing ID: ${proxy.id}\n` +
    `Details: ${JSON.stringify(details)}\nTime: ${time}`;
  return { 'x-wallet-signature': await wallet.signMessage(message), 'x-wallet-timestamp': time };
}

async function main() {
  const [supabase, rpc, ai, port] = await Promise.all([
    startMockSupabase(), startMockEnsRpc(), startMockAi(), freePort(),
  ]);
  // Set before the server loads. dotenv does not override variables that already exist.
  process.env.SUPABASE_URL = supabase.url;
  process.env.SUPABASE_ANON_KEY = 'mock';
  process.env.L1_RPC_URL = `${rpc.url}/sepolia/mock-rpc-token`;
  process.env.AI_PROVIDER_API_KEY = PLATFORM_KEY;
  process.env.AI_PROVIDER_URL = `${ai.url}/platform`;
  process.env.PORT = String(port);
  base = `http://127.0.0.1:${port}`;

  const mine = { id: 'p-owner', ens_name: 'owner.eth', wallet_address: owner.address, status: 'online', api_key: SECRETS[0] };
  const theirs = { id: 'p-stranger', ens_name: 'stranger.eth', wallet_address: stranger.address, status: 'online', api_key: SECRETS[1] };
  db.proxies.push(mine, theirs);
  db.proxy_models.push({
    id: 'm-owner', proxy_id: mine.id, model_id: 'demo', display_name: 'Demo', provider: 'custom',
    price_per_1k_input: 1, price_per_1k_output: 1, is_available: true,
  });
  ens.names = { 'owner.eth': owner.address, 'stranger.eth': stranger.address, 'new.eth': stranger.address };

  require('../src/server');
  for (let i = 0; i < 50; i++) {
    if (await fetch(`${base}/health`).then(r => r.ok, () => false)) break;
    await new Promise(r => setTimeout(r, 100));
  }

  console.log('\nSeller keys');
  const readOnlyPaths = [
    '/api/proxies', '/registry', '/v1/models', '/api/stats', '/api/proxies/missing.eth',
    '/info', '/health', '/resolve/owner.eth', '/resolve/owner.eth/avatar',
  ];
  for (const path of readOnlyPaths) {
    await check(`GET ${path} has no key`, async () => { await call('GET', path); });
  }
  await check('GET /api/proxies/:ensName is masked', async () => {
    const r = await call('GET', '/api/proxies/owner.eth');
    assert.equal(r.status, 200);
    assert.equal(r.body.has_api_key, true);
    assert.equal(r.body.api_key, '••••••');
  });
  await check('POST /api/proxies saves the key but does not return it', async () => {
    const r = await call('POST', '/api/proxies', {
      ens_name: 'new.eth', proxy_url: 'https://example.com', wallet_address: stranger.address, api_key: SECRETS[2],
    });
    assert.equal(r.status, 201);
    assert.equal(r.body.has_api_key, true);
    assert.equal(db.proxies.find(p => p.ens_name === 'new.eth')?.api_key, SECRETS[2]);
  });
  await check('402 response has no key', async () => {
    const r = await call('POST', '/v1/chat/completions', { model: 'demo', messages: [] });
    assert.equal(r.status, 402);
  });

  console.log('\nAI provider keys');
  const query = async (name: string, api_key: string, api_endpoint: string) => {
    db.proxies.push({ id: name, ens_name: `${name}.eth`, wallet_address: stranger.address, status: 'online', api_key, api_endpoint });
    db.proxy_models.push({
      id: `m-${name}`, proxy_id: name, model_id: name, display_name: name, provider: 'custom',
      price_per_1k_input: 0, price_per_1k_output: 0, is_available: true,
    });
    aiCalls.length = 0;
    return call('POST', '/v1/chat/completions', { model: name, messages: [] });
  };
  await check("platform key is never sent to a seller's own endpoint", async () => {
    for (const [name, key] of [['no-key', ''], ['short-key', 'abc']]) {
      const r = await query(name, key, `${ai.url}/seller`);
      assert.deepEqual(aiCalls, []);
      assert.equal(r.status, 502);
    }
  });
  await check("seller key is sent to the seller's own endpoint", async () => {
    assert.equal((await query('own-key', SECRETS[1], `${ai.url}/seller`)).status, 200);
    assert.deepEqual(aiCalls, [{ path: '/seller', authorization: `Bearer ${SECRETS[1]}` }]);
  });
  await check('platform key still works with the platform provider', async () => {
    assert.equal((await query('platform', '', `${ai.url}/platform`)).status, 200);
    assert.equal((await query('no-endpoint', '', '')).status, 200);
    assert.deepEqual(aiCalls, [{ path: '/platform', authorization: `Bearer ${PLATFORM_KEY}` }]);
  });

  const model = {
    model_id: 'new-model', display_name: 'New "Model" é', provider: 'custom',
    price_per_1k_input: 0.003, price_per_1k_output: 0.015, max_context_tokens: 200000,
  };
  const routes = [
    { name: 'PATCH status', method: 'PATCH', path: '/api/proxies/p-owner/status', action: 'set-status', details: { status: 'offline' }, body: { status: 'offline' } },
    { name: 'POST model', method: 'POST', path: '/api/models', action: 'add-model', details: model, body: { proxy_id: mine.id, ...model } },
    { name: 'DELETE model', method: 'DELETE', path: '/api/models/m-owner', action: 'remove-model', details: { id: 'm-owner' }, body: undefined },
  ];
  const expectRefused = async (route: typeof routes[number], headers: Record<string, string>, status: number) => {
    const before = JSON.stringify(db);
    const r = await call(route.method, route.path, route.body, headers);
    assert.equal(r.status, status, `expected ${status}, got ${r.status}: ${r.body.error}`);
    assert.equal(JSON.stringify(db), before, 'data changed');
    return r;
  };

  for (const route of routes) {
    const { action, details } = route;
    console.log(`\n${route.name}`);
    await check('no signature is refused', async () => { await expectRefused(route, {}, 401); });
    await check('malformed signature is refused', async () => {
      await expectRefused(route, { ...(await sign(owner, action, mine, details)), 'x-wallet-signature': '0x1234' }, 401);
    });
    await check('another wallet is refused', async () => {
      await expectRefused(route, await sign(stranger, action, mine, details), 403);
    });
    await check('signature for another listing is refused', async () => {
      await expectRefused(route, await sign(stranger, action, theirs, details), 403);
    });
    await check('signature for other values is refused', async () => {
      await expectRefused(route, await sign(owner, action, mine, { ...details, extra: 1 }), 403);
    });
    await check('signature for another action is refused', async () => {
      await expectRefused(route, await sign(owner, 'other', mine, details), 403);
    });
    await check('expired and future signatures are refused', async () => {
      await expectRefused(route, await sign(owner, action, mine, details, 6 * 60_000), 401);
      await expectRefused(route, await sign(owner, action, mine, details, -6 * 60_000), 401);
    });
    await check('owner is refused once the ENS name points elsewhere', async () => {
      ens.names['owner.eth'] = stranger.address;
      try { await expectRefused(route, await sign(owner, action, mine, details), 403); }
      finally { ens.names['owner.eth'] = owner.address; }
    });
    await check('ENS outage is refused without showing the RPC address', async () => {
      ens.down = true;
      try {
        const r = await expectRefused(route, await sign(owner, action, mine, details), 503);
        assert.ok(!JSON.stringify(r.body).includes('mock-rpc-token'));
      } finally { ens.down = false; }
    });
  }

  console.log('\nOwner changes');
  await check('owner can set the status, and the signature works once', async () => {
    const headers = await sign(owner, 'set-status', mine, { status: 'offline' });
    assert.equal((await call('PATCH', routes[0].path, { status: 'offline' }, headers)).status, 200);
    assert.equal(mine.status, 'offline');
    await expectRefused(routes[0], headers, 401);
  });
  await check('unknown status values are refused', async () => {
    const headers = await sign(owner, 'set-status', mine, { status: '<b>x</b>' });
    assert.equal((await call('PATCH', routes[0].path, { status: '<b>x</b>' }, headers)).status, 400);
  });
  await check('owner can add a model, and unsigned fields are ignored', async () => {
    const headers = await sign(owner, 'add-model', mine, model);
    const r = await call('POST', '/api/models', { proxy_id: mine.id, ...model, id: 'chosen-id' }, headers);
    assert.equal(r.status, 201, r.body.error);
    const saved = db.proxy_models.find(m => m.model_id === 'new-model');
    assert.equal(saved?.proxy_id, mine.id);
    assert.notEqual(saved?.id, 'chosen-id');
  });
  await check('invalid prices are refused', async () => {
    const bad = { ...model, price_per_1k_input: -1 };
    const headers = await sign(owner, 'add-model', mine, bad);
    assert.equal((await call('POST', '/api/models', { proxy_id: mine.id, ...bad }, headers)).status, 400);
  });
  await check('owner can remove a model', async () => {
    const headers = await sign(owner, 'remove-model', mine, { id: 'm-owner' });
    assert.equal((await call('DELETE', '/api/models/m-owner', undefined, headers)).status, 200);
    assert.ok(!db.proxy_models.some(m => m.id === 'm-owner'));
  });
  await check('unknown listings and models return 404', async () => {
    assert.equal((await call('PATCH', '/api/proxies/none/status', { status: 'online' })).status, 404);
    assert.equal((await call('DELETE', '/api/models/none')).status, 404);
  });

  console.log(failed ? `\n${failed} check(s) failed\n` : '\nAll checks passed\n');
  process.exit(failed ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
