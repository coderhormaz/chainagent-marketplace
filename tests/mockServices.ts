// Stand-ins for Supabase, an Ethereum RPC and an AI provider, holding dummy data only.
import http from 'http';
import type { AddressInfo } from 'net';
import { ethers } from 'ethers';

type Row = Record<string, any>;

export const db: Record<string, Row[]> = { proxies: [], proxy_models: [], transactions: [] };
/** ENS name → wallet it resolves to. Set `ens.down` to simulate an RPC outage. */
export const ens = { names: {} as Record<string, string>, down: false };

const RESOLVER = '0x00000000000000000000000000000000000000aa';
const word = (hex: string) => '0x' + hex.replace(/^0x/, '').toLowerCase().padStart(64, '0');

function listen(handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void) {
  return new Promise<{ url: string; port: number }>(resolve => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', chunk => (body += chunk));
      req.on('end', () => handler(req, body, res));
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.unref();
      resolve({ url: `http://127.0.0.1:${port}`, port });
    });
  });
}

/** The small part of the Supabase REST API that src/services/registry.ts uses. */
export const startMockSupabase = () => listen((req, body, res) => {
  const url = new URL(req.url!, 'http://mock');
  const table = url.pathname.split('/').pop()!;
  const filters = [...url.searchParams].filter(([, v]) => v.startsWith('eq.'));
  const matches = (row: Row) => filters.every(([k, v]) => String(row[k]) === v.slice(3));
  const send = (status: number, data: unknown) => {
    const count = Array.isArray(data) ? data.length : 1;
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Range': `0-${count}/${count}` });
    res.end(req.method === 'HEAD' ? undefined : JSON.stringify(data));
  };
  if (!db[table]) return send(404, { message: `No mock table ${table}` });

  let rows = db[table].filter(matches);
  if (req.method === 'POST') {
    const row = { id: ethers.uuidV4(ethers.randomBytes(16)), ...JSON.parse(body) };
    if (table === 'proxies') row.status = 'online';
    if (table === 'proxy_models') row.is_available = true;
    db[table].push(row);
    rows = [row];
  } else if (req.method === 'PATCH') {
    rows.forEach(row => Object.assign(row, JSON.parse(body)));
  } else if (req.method === 'DELETE') {
    db[table] = db[table].filter(row => !matches(row));
  }

  if (url.searchParams.get('select')?.includes('proxy_models(')) {
    rows = rows.map(p => ({ ...p, proxy_models: db.proxy_models.filter(m => m.proxy_id === p.id) }));
  }
  if (!req.headers.accept?.includes('pgrst.object')) return send(200, rows);
  return rows.length === 1 ? send(200, rows[0]) : send(406, { code: 'PGRST116', message: 'No single row' });
});

/** Answers the registry and resolver calls ethers makes for an ENS address lookup on Sepolia. */
export const startMockEnsRpc = () => listen((_req, body, res) => {
  const answer = ({ id, method, params }: any) => {
    const ok = (result: string) => ({ jsonrpc: '2.0', id, result });
    if (method === 'eth_chainId') return ok('0xaa36a7');
    if (method !== 'eth_call') return ok('0x1');
    if (ens.down) return { jsonrpc: '2.0', id, error: { code: -32000, message: 'mock outage' } };

    const data: string = params[0].data;
    const node = '0x' + data.slice(10, 74);
    const name = Object.keys(ens.names).find(n => ethers.namehash(n) === node);
    if (data.startsWith('0x0178b8bf')) return ok(word(name ? RESOLVER : '0')); // resolver(bytes32)
    if (data.startsWith('0x3b3b57de')) return ok(word(name ? ens.names[name] : '0')); // addr(bytes32)
    return ok(word('0'));
  };
  const parsed = JSON.parse(body);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(Array.isArray(parsed) ? parsed.map(answer) : answer(parsed)));
});

/** Stands in for any AI provider and records which key each path received. */
export const aiCalls: { path: string; authorization?: string }[] = [];
export const startMockAi = () => listen((req, _body, res) => {
  aiCalls.push({ path: req.url!, authorization: req.headers.authorization });
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'mock reply' } }] }));
});

export async function freePort(): Promise<number> {
  return new Promise(resolve => {
    const probe = http.createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}
