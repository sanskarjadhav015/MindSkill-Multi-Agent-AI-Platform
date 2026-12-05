# MindSkill AI — Production Deployment & Operations Guide

## 1. Production Architecture
- **Public Entry:** Reverse proxy (TLS termination via Nginx/ALB/Cloudflare) -> `mindskill-gateway` (`:8000`).
- **Internal Microservices (private Docker/VPC network only, never publicly exposed):**
  - `auth` (`:8001`) — Firebase Admin verification, user profiles, credits.
  - `chat` (`:8002`) — Conversations & message persistence.
  - `agent` (`:8003`) — Multi-agent orchestration, RAG, Tesseract OCR (`eng`).
  - `billing` (`:8004`) — Razorpay orders, verification, webhooks.
- **State & Storage:** MongoDB Atlas (persistent), Redis (sessions/rate-limiting, bound to `127.0.0.1` or private VPC), Qdrant (vector embeddings), S3 (uploaded/generated assets).
- **Frontend:** Static Vite production build (`mindskill/frontend/dist`) served via CDN (CloudFront/Vercel/Netlify) with `VITE_SERVER_URI` pointing to the public Gateway HTTPS URL.

## 2. Environment & Secrets Separation
- **Local Dev:** Service `.env` files (gitignored) + `docker-compose.yml`.
- **CI:** Placeholder secrets only (`ci-placeholder`); no production keys or deployments.
- **Production:** Inject secrets via AWS Secrets Manager / SSM Parameter Store or platform env vars; never commit `.env` files.
- **Reference:** See `mindskill/backend/.env.example`.

## 3. Build & Deployment Checklist
1. **Pre-flight:** Verify `.env` secrets are populated and `VITE_SERVER_URI` is set to the production HTTPS Gateway URL.
2. **Validate Compose:** `docker compose -f docker-compose.yml config --quiet`
3. **Build Images:** `docker compose build` (tag with git SHA for versioning).
4. **Build Frontend:** `cd mindskill/frontend && npm ci && npm run build`
5. **Deploy:** `docker compose up -d --no-deps <service>` (rolling/targeted updates).
6. **Health Verification:**
   - `curl -f http://localhost:8000/health`
   - `docker exec mindskill-redis redis-cli PING`
   - Verify internal ports `8001–8004` are not exposed on host.

## 4. Rollback Strategy (Non-Destructive)
- **Containers:** Re-tag or deploy the previous known-good image SHA (`docker compose up -d --no-deps <service>`).
- **Data Safety:** Never run `docker compose down -v` or flush Redis/MongoDB during rollback. Schema changes must remain backward-compatible.

## 5. Backup & Recovery
- **MongoDB (Critical):** Automated daily MongoDB Atlas snapshots + point-in-time recovery.
- **Redis (Transient/Session):** Sessions expire via TTL; no destructive flush. Optional RDB/AOF if session persistence across restarts is required.
- **S3 / Uploads:** Enable S3 bucket versioning for user-uploaded documents.
- **Qdrant:** Periodic collection snapshots for persistent vector indexes.

## 6. Monitoring & Alerting Thresholds
- **Health/Readiness:** Alert on `/health` or `/ready` non-200 for > 1 minute.
- **Latency & Errors:** Alert on Gateway 5xx rate > 2% or p95 latency > 5s.
- **AI Observability (M3):** Monitor `x-request-id` logs for LLM fallback spikes, timeouts, and token/cost anomalies.
