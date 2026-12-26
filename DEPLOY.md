# NebulaProxy — Flaregun Rotating Proxy Deployment Guide

General-purpose rotating edge proxy on Cloudflare Workers utilizing `@miclivs/flaregun` architecture.
Streams large binary payloads (video & images) with zero buffering, preserves upstream response headers/status, supports CORS, enforces strict SSRF protection, and rotates egress IPs across a Flaregun worker fleet.

---

## Architecture

1. **Gateway Worker (`nebulaproxy`)**:
   - Ingress endpoint: `https://nebulaproxy.<account>.workers.dev/api/proxy?url=<target>&mode=json`
   - Handles SSRF filtering, header forwarding, CORS, and request routing.
   - Rotates egress across deployed Flaregun mesh workers using configurable strategies (`adaptive`, `round-robin`, `random`).
   - Streams raw binary bodies (`ReadableStream`) directly to client — no buffering memory hit on large videos or images.

2. **Flaregun Fleet (`WORKER_COUNT=20`)**:
   - Fleet of lightweight edge workers deployed across Cloudflare colos.
   - Distributes outbound requests across distinct egress IPs to prevent rate-limiting (such as Pollinations `FREE_LIMIT`).

---

## Environment Variables

| Variable | Description | Default | Location |
|---|---|---|---|
| `CF_API_TOKEN` | Cloudflare API Token (Workers Edit permission) | - | Secret / CLI env |
| `CF_ACCOUNT_ID` | Cloudflare Account ID | - | Secret / CLI env |
| `WORKER_COUNT` | Number of Flaregun edge workers in the fleet | `20` | `wrangler.toml` vars |
| `FLAREGUN_STRATEGY` | Rotation strategy: `adaptive`, `round-robin`, `random` | `adaptive` | `wrangler.toml` vars |
| `FLEET_URLS` | Comma-separated list of deployed Flaregun worker URLs | - | `wrangler secret put FLEET_URLS` |

---

## Step-by-Step Deployment Process

### Step 1: Install Dependencies
```bash
npm install
```

### Step 2: Initialize Flaregun
Authenticate Flaregun with your Cloudflare account:
```bash
npx flaregun init
```
Provide your `CF_ACCOUNT_ID` and `CF_API_TOKEN` when prompted (or ensure they are set in your environment).

### Step 3: Deploy Flaregun Worker Fleet
Deploy the rotating fleet of 20 edge workers:
```bash
npx flaregun up 20
```
List deployed fleet worker endpoints:
```bash
npx flaregun ls
```

### Step 4: Configure Fleet URLs in Gateway
Set the comma-separated list of fleet worker URLs in the gateway worker secrets:
```bash
npx wrangler secret put FLEET_URLS
# Paste the comma-separated URLs from `flaregun ls`
```

### Step 5: Deploy NebulaProxy Gateway
```bash
npx wrangler deploy
```

---

## API Usage

- **Stream Mode (Default - for Images & Videos):**
  ```bash
  curl -L "https://nebulaproxy.rayhan1789789.workers.dev/api/proxy?url=https://image.pollinations.ai/prompt/cyberpunk%20city" --output image.jpg
  ```

- **JSON Mode (for APIs & Text):**
  ```bash
  curl "https://nebulaproxy.rayhan1789789.workers.dev/api/proxy?url=https://api.github.com&mode=json"
  ```

- **Health & Fleet Status:**
  ```bash
  curl "https://nebulaproxy.rayhan1789789.workers.dev/api/health"
  ```
