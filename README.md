# ChainAgent: Decentralised AI Agent Marketplace

ChainAgent is a pay-per-query marketplace where AI agents and developers buy LLM responses with USDC instead of a subscription. It answers unpaid requests with HTTP 402, checks the USDC transfer on the Base Sepolia testnet, and then forwards the prompt to the seller's AI provider. It is built with TypeScript, Express, ethers.js, ENS and Supabase, and it won an ENS pool prize at ETHMumbai 2026.

**Live demo:** https://decentralised-ai-agent-marketplace.vercel.app

**Case study:** [How ChainAgent uses ENS and x402](https://hormazdaruwala.com/work/chainagent)

All payments use testnet USDC, not real money.

## Features

- **Pay per query:** an x402-style flow on an OpenAI-compatible `/v1/chat/completions` endpoint. Buyers need no account or API key.
- **On-chain payment check:** the server reads the transaction receipt from Base Sepolia and looks for a USDC transfer of at least the asked amount to the seller's wallet. Each transaction hash is accepted once.
- **Free models:** models priced at 0 skip the payment step.
- **Seller registration:** sellers list an ENS name, wallet, AI provider endpoint and key, then add models with their own prices.
- **ENS lookups:** reads proxy details from ENS text records and, when an Ethereum RPC is configured, checks that a seller's ENS name resolves to the wallet they submit.
- **Marketplace page:** search sellers and models, see query counts and USDC volume, and try the payment flow by pasting a transaction hash.
- **Agent skill file:** [`skills/chainagent-x402/SKILL.md`](skills/chainagent-x402/SKILL.md) describes the API and payment steps for AI agents.

## How it works

```mermaid
sequenceDiagram
    participant B as Buyer or agent
    participant S as ChainAgent server
    participant C as Base Sepolia
    participant A as AI provider
    B->>S: POST /v1/chat/completions
    S-->>B: 402 with amount, recipient and token
    B->>C: Transfer USDC to the seller
    B->>S: Same request with x-payment-proof header
    S->>C: Read the transaction receipt
    S->>A: Forward the prompt
    A-->>S: Response
    S-->>B: AI response
```

The price of one query is the model's listed input price plus its output price, whatever the number of tokens. Payments use the USDC contract `0x036CbD53842c5426634e7929541eC2318f3dCF7e` on Base Sepolia (chain ID 84532).

This is a custom version of the x402 idea: the buyer sends a normal USDC transfer and passes the transaction hash as proof. It does not use the official x402 packages or a payment facilitator.

### Example

```bash
curl -i http://localhost:3000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model": "gpt-4o", "messages": [{"role": "user", "content": "Hello"}]}'
```

The first response is a 402 with the payment details. After the transfer is confirmed, send the request again with the header `x-payment-proof: <transaction hash>`.

### API endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/v1/chat/completions` | AI query, payment required for paid models |
| `GET` | `/v1/models` | Available models and prices |
| `GET` | `/api/proxies` | Registered sellers and their models |
| `GET` | `/api/proxies/:ensName` | One seller and its models |
| `POST` | `/api/proxies` | Register a seller |
| `PATCH` | `/api/proxies/:id/status` | Set a listing `online` or `offline`, owner only |
| `POST` | `/api/models` | Add a model to a listing, owner only |
| `DELETE` | `/api/models/:id` | Remove a model, owner only |
| `GET` | `/api/stats` | Sellers, models, transactions and volume |
| `GET` | `/resolve/:ensName` | Proxy details from ENS text records |
| `GET` | `/resolve/:ensName/avatar` | ENS avatar |
| `GET` | `/info`, `/health` | Server details and health check |

Seller API keys are never returned. Responses show `has_api_key` and a masked `api_key` instead.

### Owner signature

The owner-only endpoints need a message signed (`personal_sign`) by the wallet registered on the listing:

```
ChainAgent Marketplace

Action: set-status
Listing: seller.eth
Listing ID: <proxy id>
Details: {"status":"offline"}
Time: 2026-01-01T12:00:00.000Z
```

Send the signature as `x-wallet-signature` and the same time as `x-wallet-timestamp`. Signatures expire after 5 minutes. When an Ethereum RPC is configured, the ENS name must also still resolve to that wallet.

| Action | `Details`, as JSON with no spaces and keys in this order |
| --- | --- |
| `set-status` | `status` |
| `add-model` | `model_id`, `display_name`, `provider`, `price_per_1k_input`, `price_per_1k_output`, `max_context_tokens` (left out if not sent) |
| `remove-model` | `id` |

### ENS text records

`/resolve/:ensName` reads `x402.models`, `x402.pricePer1kInput`, `x402.pricePer1kOutput`, `x402.recipient`, `x402.status`, `url`, `avatar` and `description`. If the name has no `x402.recipient` record, or no RPC is configured, the server returns its own fallback values.

## Tech stack

| Part | Technology |
| --- | --- |
| Server | Node.js, TypeScript 5, Express 5 |
| Blockchain | ethers.js 6, Base Sepolia, USDC |
| Identity | ENS (mainnet, Sepolia or Holesky, based on the RPC URL) |
| Database | Supabase |
| AI | OpenRouter by default, or any OpenAI-compatible endpoint |
| Frontend | HTML, CSS and plain JavaScript |

## Getting started

You need Node.js 20 or later, a Supabase project, and an API key for OpenRouter or another OpenAI-compatible provider.

```bash
git clone https://github.com/coderhormaz/chainagent-marketplace.git
cd chainagent-marketplace
npm install
cp .env.example .env
npm run dev
```

Set the variables below in `.env`, then open `http://localhost:3000`.

| Variable | Purpose | Required |
| --- | --- | --- |
| `SUPABASE_URL`, `SUPABASE_ANON_KEY` | Sellers, models and transaction log | For the marketplace page |
| `AI_PROVIDER_API_KEY` | Default AI key when a seller has not set one, only ever sent to `AI_PROVIDER_URL` | Yes, unless every seller has a key |
| `AI_PROVIDER_URL` | Default chat completions endpoint | No |
| `FALLBACK_RECIPIENT` | Wallet that receives payments for unlisted models | For paid queries without a listed seller |
| `FALLBACK_MODELS`, `FALLBACK_PRICE_INPUT`, `FALLBACK_PRICE_OUTPUT` | Default models and prices | No |
| `L1_RPC_URL` | Ethereum RPC used for ENS | For ENS features |
| `PROXY_SELLER_ENS` | ENS name shown by `/info` | No |
| `BASE_SEPOLIA_RPC_URL`, `USDC_ADDRESS_BASE_SEPOLIA` | Payment network settings, defaults included | No |
| `DEMO_UPSTREAM_MODEL` | Sends every query to one model | No |
| `PORT` | Server port, default 3000 | No |

### Database

The SQL schema is not in the repository yet. The code expects these Supabase tables:

| Table | Columns used |
| --- | --- |
| `proxies` | `id`, `ens_name`, `proxy_url`, `wallet_address`, `description`, `status`, `total_queries`, `total_earned_usdc`, `api_key`, `api_endpoint`, `created_at`, `updated_at` |
| `proxy_models` | `id`, `proxy_id`, `model_id`, `display_name`, `provider`, `price_per_1k_input`, `price_per_1k_output`, `max_context_tokens`, `is_available` |
| `transactions` | `id`, `tx_hash`, `proxy_id`, `model_id`, `amount_usdc`, `buyer_address` |

An `increment_proxy_counters` database function is used if it exists.

### Test the payment flow

With the server running:

```bash
npm run test:client
```

The script requests a query, pays the 402 on Base Sepolia and retries. The payment step needs `TESTER_PRIVATE_KEY` set to a test wallet that holds Base Sepolia ETH and test USDC. Use a wallet with no real funds.

### Test the listing rules

```bash
npm run test:listings
```

This starts the server against a mock database and a mock ENS resolver, then checks that API keys stay private and that only the owner can change a listing. It needs no accounts or network access.

## Project structure

```
src/
  server.ts               Express routes
  middleware/x402.ts      402 response and payment check
  utils/verifier.ts       USDC transfer verification
  utils/ens.ts            ENS records, avatars and wallet matching
  utils/ownership.ts      Owner signature check for listing changes
  services/registry.ts    Sellers, models, transactions and stats
  services/ai.ts          Requests to the AI provider
public/                   Marketplace page
tests/                    Payment flow and listing rule scripts
skills/chainagent-x402/   Instructions for AI agents
```

## Limitations

- Testnet only.
- The marketplace is not fully decentralised. Payments are on-chain, but the seller list is stored in Supabase and queries pass through this server. The `proxy_url` a seller submits is saved but not called.
- The marketplace page lists sellers from the database. ENS is used for lookups and wallet checks, not for finding sellers.
- When several sellers list the same model, the first match is used.
- The web page uses a browser wallet only to sign listing changes. The USDC transfer is made separately.
- Smart contract wallets cannot sign listing changes yet.
- Streaming responses are not supported.

## Possible improvements

- Add the Supabase schema as a migration file.
- Add wallet connection to the page so payment takes one click.
- Let buyers choose a seller, or route to the cheapest one.
- Charge by actual token usage instead of a fixed price per query.
- Support the standard x402 payment header so existing x402 clients work.
- Route queries to each seller's own proxy URL to make the service less centralised.

## License

No licence has been added to the project yet. Some folders under `skills/` have their own licence files.

## Author

Built by [Hormaz Daruwala](https://hormazdaruwala.com) ([@coderhormaz](https://github.com/coderhormaz)) with [@coderrazzaq](https://github.com/coderrazzaq) for ETHMumbai 2026, as part of Team Code Blockerz.
