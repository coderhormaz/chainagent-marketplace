import express from 'express';
import cors from 'cors';
import path from 'path';
import { config } from './config';
import { x402Middleware } from './middleware/x402';
import { proxyChatCompletion } from './services/ai';
import { isSupabaseConfigured } from './services/supabase';
import {
  getProxyMetadata,
  normalizeEnsName,
  normalizeProxyUrl,
  normalizeWalletAddress,
  resolveProxyUrl,
  resolveEnsAvatar,
  verifyEnsWalletBinding,
} from './utils/ens';
import { assertListingOwner, OwnerCheckError } from './utils/ownership';
import {
  listProxies,
  getProxy,
  getProxyById,
  registerProxy,
  updateProxyStatus,
  addModel,
  getModelById,
  removeModel,
  listAllModels,
  getStats,
  toPublicProxy,
} from './services/registry';

const app = express();

app.use(cors());
app.use(express.json());

// ── Serve Frontend ──────────────────────────────────────────
app.use(express.static(path.join(__dirname, '..', 'public')));

// ── Health ──────────────────────────────────────────────────
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', timestamp: Date.now() });
});

// ── Platform Stats ──────────────────────────────────────────
app.get('/api/stats', async (_req, res) => {
  try {
    const stats = await getStats();
    res.json(stats);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ── Proxy Info ──────────────────────────────────────────────
app.get('/info', async (_req, res) => {
  try {
    const ensName = config.proxySellerEns || 'chainagent.eth';
    const metadata = await getProxyMetadata(ensName);
    res.json({
      name: 'ChainAgent Proxy',
      ensName,
      chainId: config.baseSepolia.chainId,
      network: 'Base Sepolia',
      usdcAddress: config.baseSepolia.usdcAddress,
      ...metadata,
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ── Models (from Supabase) ──────────────────────────────────
app.get('/v1/models', async (_req, res) => {
  try {
    const models = await listAllModels();
    const data = models.map(m => ({
      id: m.model_id,
      object: 'model',
      display_name: m.display_name,
      provider: m.provider,
      pricing: {
        per_1k_input_tokens: `${m.price_per_1k_input} USDC`,
        per_1k_output_tokens: `${m.price_per_1k_output} USDC`,
      },
      max_context_tokens: m.max_context_tokens,
    }));
    res.json({ object: 'list', data });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ── ENS Resolver ────────────────────────────────────────────
app.get('/resolve/:ensName', async (req, res) => {
  try {
    const ensName = normalizeEnsName(req.params.ensName);
    const [metadata, url, avatar] = await Promise.all([
      getProxyMetadata(ensName),
      resolveProxyUrl(ensName),
      resolveEnsAvatar(ensName),
    ]);
    res.json({ ensName, url, avatar, ...metadata });
  } catch (e: any) {
    res.status(404).json({ error: e.message });
  }
});

app.get('/resolve/:ensName/avatar', async (req, res) => {
  try {
    const ensName = normalizeEnsName(req.params.ensName);
    const avatar = await resolveEnsAvatar(ensName);
    if (!avatar) { res.status(404).json({ error: 'No avatar set' }); return; }
    res.json({ ensName, avatar });
  } catch (e: any) {
    res.status(404).json({ error: e.message });
  }
});

// ── Registry (Supabase-backed) ──────────────────────────────
app.get('/api/proxies', async (_req, res) => {
  try {
    const proxies = await listProxies();
    res.json({ proxies: proxies.map(toPublicProxy) });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/proxies/:ensName', async (req, res) => {
  try {
    const proxy = await getProxy(normalizeEnsName(req.params.ensName));
    if (!proxy) { res.status(404).json({ error: 'Not found' }); return; }
    res.json(toPublicProxy(proxy));
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/proxies', async (req, res) => {
  try {
    const { ens_name, proxy_url, wallet_address, description, api_key, api_endpoint } = req.body;
    if (!ens_name || !proxy_url || !wallet_address) {
      res.status(400).json({ error: 'ens_name, proxy_url, and wallet_address are required' });
      return;
    }

    const normalizedEnsName = normalizeEnsName(ens_name);
    const normalizedProxyUrl = normalizeProxyUrl(proxy_url);
    const normalizedWalletAddress = normalizeWalletAddress(wallet_address);

    if (api_endpoint) {
      normalizeProxyUrl(api_endpoint);
    }

    await verifyEnsWalletBinding(normalizedEnsName, normalizedWalletAddress);

    const proxy = await registerProxy({
      ens_name: normalizedEnsName,
      proxy_url: normalizedProxyUrl,
      wallet_address: normalizedWalletAddress,
      description,
      api_key,
      api_endpoint,
    });

    res.status(201).json(toPublicProxy(proxy));
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
});

// ── Listing changes (owner's wallet signature required) ─────
function sendChangeError(res: express.Response, e: any) {
  res.status(e instanceof OwnerCheckError ? e.status : 500).json({ error: e.message });
}

app.patch('/api/proxies/:id/status', async (req, res) => {
  try {
    const status = req.body?.status;
    if (status !== 'online' && status !== 'offline') {
      res.status(400).json({ error: 'status must be "online" or "offline"' });
      return;
    }

    const proxy = await getProxyById(req.params.id);
    if (!proxy) { res.status(404).json({ error: 'Not found' }); return; }

    await assertListingOwner(req, proxy, 'set-status', { status });
    await updateProxyStatus(proxy.id, status);
    res.json({ success: true });
  } catch (e: any) {
    sendChangeError(res, e);
  }
});

const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
const isPrice = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

app.post('/api/models', async (req, res) => {
  try {
    const {
      proxy_id, model_id, display_name, provider,
      price_per_1k_input, price_per_1k_output, max_context_tokens,
    } = req.body ?? {};

    if (!proxy_id || !isText(model_id) || !isText(display_name) || !isText(provider)) {
      res.status(400).json({ error: 'proxy_id, model_id, display_name, and provider are required' });
      return;
    }
    if (!isPrice(price_per_1k_input) || !isPrice(price_per_1k_output)) {
      res.status(400).json({ error: 'price_per_1k_input and price_per_1k_output must be numbers, 0 or higher' });
      return;
    }

    const proxy = await getProxyById(proxy_id);
    if (!proxy) { res.status(404).json({ error: 'Proxy not found' }); return; }

    // Only these signed fields are saved; anything else in the body is ignored.
    const details = {
      model_id, display_name, provider, price_per_1k_input, price_per_1k_output, max_context_tokens,
    };
    await assertListingOwner(req, proxy, 'add-model', details);
    const model = await addModel({ proxy_id: proxy.id, ...details });
    res.status(201).json(model);
  } catch (e: any) {
    sendChangeError(res, e);
  }
});

app.delete('/api/models/:id', async (req, res) => {
  try {
    const model = await getModelById(req.params.id);
    const proxy = model && await getProxyById(model.proxy_id);
    if (!model || !proxy) { res.status(404).json({ error: 'Not found' }); return; }

    await assertListingOwner(req, proxy, 'remove-model', { id: model.id });
    await removeModel(model.id);
    res.json({ success: true });
  } catch (e: any) {
    sendChangeError(res, e);
  }
});

// ── Legacy registry compat ──────────────────────────────────
app.get('/registry', async (_req, res) => {
  try {
    const proxies = await listProxies();
    res.json({ proxies: proxies.map(toPublicProxy) });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ── Core: x402-gated AI completions ─────────────────────────
app.post('/v1/chat/completions', x402Middleware, async (req, res) => {
  try {
    const creds = (req as any)._proxyCreds;
    const result = await proxyChatCompletion(req.body, creds);
    res.json(result);
  } catch (e: any) {
    const msg = e.message || 'Upstream AI error';
    console.error('[Server] AI proxy error:', msg);

    // Determine appropriate status code based on error type
    let statusCode = 502;
    if (msg.includes('Invalid API key') || msg.includes('rejected')) statusCode = 401;
    else if (msg.includes('Rate limit')) statusCode = 429;
    else if (msg.includes('Cannot connect')) statusCode = 503;

    res.status(statusCode).json({
      error: { message: msg, type: 'upstream_error' },
    });
  }
});

// ── Start ───────────────────────────────────────────────────
app.listen(config.port, () => {
  console.log('');
  console.log('  ╔══════════════════════════════════════════════╗');
  console.log('  ║        ⚡ ChainAgent Proxy Server            ║');
  console.log('  ╠══════════════════════════════════════════════╣');
  console.log(`  ║  Port:      ${String(config.port).padEnd(33)}║`);
  console.log(`  ║  Network:   Base Sepolia (${config.baseSepolia.chainId})${' '.repeat(15)}║`);
  console.log(`  ║  ENS:       ${(config.proxySellerEns || 'fallback mode').padEnd(33)}║`);
  console.log(`  ║  Supabase:  ${(isSupabaseConfigured ? 'connected' : 'disabled').padEnd(33)}║`);
  console.log('  ╚══════════════════════════════════════════════╝');
  console.log('');
});

export default app;
