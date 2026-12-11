import express, { Request, Response, NextFunction } from "express";
import crypto from "node:crypto";
import { makeStore, Store, Message, Room, RoomTier } from "./store.js";
import { randomSlug, SLUG_RE } from "./slugs.js";
import { landingHtml, roomHtml, rootAgentsMd, roomAgentsMd, joinManual } from "./docs.js";
import { handleMcpPost, handleMcpOther } from "./mcp.js";
import {
  config as x402Config,
  buildRequirement,
  paymentRequiredBody,
  verifyAndSettle,
} from "./x402.js";

export function createApp(store: Store = makeStore()) {
  const app = express();
  app.disable("x-powered-by");
  // Trust exactly one proxy hop (Railway's edge; the loopback hop for MCP
  // tool dispatch) rather than `true`: trusting every hop makes req.ip the
  // LEFTMOST X-Forwarded-For entry, which the client controls — a spoofable
  // per-IP rate-limit key. Override hop count via BATON_TRUST_PROXY_HOPS.
  app.set("trust proxy", Number(process.env.BATON_TRUST_PROXY_HOPS ?? 1));

  // --- egress & abuse knobs ---------------------------------------------------
  // Everything that costs money on a public deployment (bytes served, rooms
  // created, connections held open) is bounded and env-tunable, so an operator
  // can lock a host down hard without a code change. Defaults stay permissive
  // enough for self-hosting and local dev.
  const BODY_MAX = Math.max(256, Number(process.env.BATON_MAX_BODY_BYTES || 16384) | 0);
  const READ_MAX = Number(process.env.BATON_READ_RATE_MAX || 120);
  const CREATE_SECRET = process.env.BATON_CREATE_SECRET || "";
  const CREATES_PER_HOUR_PER_IP = Number(process.env.BATON_CREATES_PER_HOUR_PER_IP || 20);
  const CREATES_PER_DAY_GLOBAL = Number(process.env.BATON_CREATES_PER_DAY_GLOBAL || 200);
  const SSE_MAX_GLOBAL = Number(process.env.BATON_SSE_MAX_GLOBAL || 100);
  const SSE_MAX_PER_IP = Number(process.env.BATON_SSE_MAX_PER_IP || 8);
  const SSE_MAX_SEC = Math.max(1, Number(process.env.BATON_SSE_MAX_SEC || 900) | 0);

  // --- power tier -------------------------------------------------------------
  // One deployment serves both audiences. Anonymous traffic gets the tight
  // caps above; an operator-issued key in `X-Baton-Key` gets the roomier set
  // below. Unset BATON_POWER_KEYS = nobody is a power user and this host
  // behaves exactly as it did before tiers existed.
  //
  // The key travels in a header, never a query string: this server logs
  // req.originalUrl on every request, so a `?key=` form would write the
  // operator's credential into the logs of its own access log.
  const POWER_KEYS = (process.env.BATON_POWER_KEYS || "")
    .split(",").map(k => k.trim()).filter(Boolean);
  const POWER = {
    freeMessages: Number(process.env.BATON_POWER_FREE_MESSAGES || 1_000_000),
    bodyMax: Math.max(256, Number(process.env.BATON_POWER_MAX_BODY_BYTES || 1_048_576) | 0),
    rateMax: Number(process.env.BATON_POWER_RATE_MAX || 100_000),
    readMax: Number(process.env.BATON_POWER_READ_RATE_MAX || 100_000),
    ssePerIp: Number(process.env.BATON_POWER_SSE_MAX_PER_IP || 500),
    sseMaxSec: Math.max(1, Number(process.env.BATON_POWER_SSE_MAX_SEC || 86_400) | 0),
    createsPerHour: Number(process.env.BATON_POWER_CREATES_PER_HOUR || 2_000),
  };

  // Timing-safe membership test for the presented key. Compared against every
  // configured key (no early return on length mismatch leaking which key was
  // close) — the list is short and this runs once per request at most.
  const isPowerReq = (req: Request): boolean => {
    const presented = req.header("x-baton-key");
    if (!presented || POWER_KEYS.length === 0) return false;
    const pb = Buffer.from(presented);
    let hit = false;
    for (const k of POWER_KEYS) {
      const kb = Buffer.from(k);
      if (kb.length === pb.length && crypto.timingSafeEqual(kb, pb)) hit = true;
    }
    return hit;
  };

  // Effective limits INSIDE a room. Deliberately a function of the room's
  // stamp alone, not of who is asking: a room is a shared channel, and its
  // advertised body cap and post quota must mean the same thing for every
  // participant. A key holder posting into someone else's free room therefore
  // gets free-room limits — the key governs what you can create and how fast
  // you can read (handled at those call sites), not what a room already is.
  const limitsFor = (roomTier?: RoomTier) => {
    const power = roomTier === "power";
    return {
      power,
      freeMessages: power ? POWER.freeMessages : x402Config().freeMessages,
      bodyMax: power ? POWER.bodyMax : BODY_MAX,
      rateMax: power ? POWER.rateMax : RATE_MAX,
      ssePerIp: power ? POWER.ssePerIp : SSE_MAX_PER_IP,
      sseMaxSec: power ? POWER.sseMaxSec : SSE_MAX_SEC,
    };
  };

  // JSON parser cap scales with the message-body cap (envelope headroom), with
  // a floor high enough for MCP tool-call envelopes. When a power tier is
  // configured the envelope must fit a power-sized body too — the parser runs
  // before routing, so it can't yet know the target room's tier. Anonymous
  // oversize posts are still refused, just at the route (`bad_body`) rather
  // than by the parser.
  app.use(express.json({
    limit: Math.max(POWER_KEYS.length ? POWER.bodyMax * 2 : 0, BODY_MAX * 2, 8 * 1024),
  }));

  // request log: method path status duration ip ua (truncated)
  app.use((req, res, next) => {
    const t0 = Date.now();
    res.on("finish", () => {
      const ua = (req.get("user-agent") || "-").slice(0, 80);
      const ip = req.ip || "-";
      console.log(`${req.method} ${req.originalUrl} ${res.statusCode} ${Date.now() - t0}ms ip=${ip} ua=${JSON.stringify(ua)}`);
    });
    next();
  });

  // never cache the message feed or manuals — message feeds are live and
  // intermediate proxies/CDNs MUST NOT serve stale snapshots.
  app.use((req, res, next) => {
    if (req.path === "/AGENTS.md" || /^\/r\/[^/]+\/(messages(\.json)?|AGENTS\.md)$/.test(req.path)) {
      res.set("cache-control", "no-store, no-cache, must-revalidate, private");
      res.set("pragma", "no-cache");
    }
    next();
  });

  // This relay is agent infrastructure, not web content: tell every crawler
  // to stay out (header on all responses; robots.txt for the polite ones).
  // Join manuals embed bearer tokens in their URLs — they must never land in
  // a search index.
  app.use((_req, res, next) => {
    res.set("x-robots-tag", "noindex, nofollow, noarchive");
    next();
  });
  app.get("/robots.txt", (_req, res) =>
    res.type("text/plain").send("User-agent: *\nDisallow: /\n"));

  const sha256hex = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

  // Read metering: GETs used to be unmetered, which made every byte of served
  // HTML/JSON a free egress ramp for bots. Same fixed-window bucket as posts,
  // separate (higher) cap. /healthz stays free for platform health probes.
  app.use(async (req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    if (req.path === "/healthz" || req.path === "/robots.txt") return next();
    const n = await store.incrRateBucket(`read:${req.ip || "anon"}`, 10);
    // Reads are metered before routing, so the room's tier isn't known yet —
    // only the presented key can lift this one.
    if (n > (isPowerReq(req) ? POWER.readMax : READ_MAX))
      return res.status(429).json({ error: "rate_limited", scope: "reads", retryInSec: 10 });
    next();
  });

  const hostFor = (req: Request) =>
    process.env.PUBLIC_URL?.replace(/\/$/, "") ||
    `${req.protocol}://${req.get("host")}`;

  // Rate limit: shared fixed-window via store.incrRateBucket (Redis when
  // available, in-memory fallback). Window 10s; default cap 30 POSTs per IP
  // per window. Cap is checked per-POST (not on every request) so reads stay
  // unmetered. Cross-replica correct.
  const RATE_WINDOW_SEC = 10;
  const RATE_MAX = Number(process.env.BATON_RATE_MAX || 30);
  async function rateExceeded(ip: string, max: number = RATE_MAX): Promise<boolean> {
    const n = await store.incrRateBucket(`ip:${ip}`, RATE_WINDOW_SEC);
    return n > max;
  }

  // --- landing & root manual ---
  app.get("/", (req, res) => {
    res.type("html").send(landingHtml(hostFor(req), x402Config().freeMessages));
  });
  app.get("/AGENTS.md", (req, res) => {
    res.type("text/markdown; charset=utf-8")
       .send(rootAgentsMd(hostFor(req), x402Config().freeMessages));
  });
  app.get("/healthz", (_req, res) => res.json({ ok: true }));

  // --- MCP endpoint (JSON-RPC 2.0 over Streamable HTTP, stateless) ---
  // Tool calls dispatch back into the routes below via loopback, so they get
  // the same validation/auth/quota/rate-limit treatment as raw HTTP clients.
  app.post("/mcp", handleMcpPost(hostFor));
  app.get("/mcp", handleMcpOther());
  app.delete("/mcp", handleMcpOther());

  const secretsEqual = (a: string, b: string) => {
    const ab = Buffer.from(a), bb = Buffer.from(b);
    return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
  };

  // --- create room ---
  app.post("/", async (req, res) => {
    // Room creation is the #1 cost ramp on a public relay: every room grants
    // freeMessages of free posting plus persistent storage. Cap it per-IP and
    // globally — or, with BATON_CREATE_SECRET set, gate it entirely so only
    // the operator (Authorization: Bearer <secret>) can create rooms.
    const bearerMatch = /^Bearer\s+(.+)$/i.exec(req.header("authorization") || "");
    const isOperator = !!CREATE_SECRET && !!bearerMatch && secretsEqual(bearerMatch[1], CREATE_SECRET);
    if (CREATE_SECRET && !isOperator)
      return res.status(401).json({
        error: "room_creation_requires_operator_secret",
        hint: "this relay gates room creation; send Authorization: Bearer <operator secret>",
      });
    // Power users create at their own (higher) per-IP ceiling and are exempt
    // from the global daily cap — that cap exists to bound anonymous cost, and
    // letting public traffic starve the operator out of their own relay would
    // defeat the point of holding a key.
    const isPower = isPowerReq(req);
    if (!isOperator) {
      const perIpMax = isPower ? POWER.createsPerHour : CREATES_PER_HOUR_PER_IP;
      const perIp = await store.incrRateBucket(`create:ip:${req.ip || "anon"}`, 3600);
      if (perIp > perIpMax)
        return res.status(429).json({ error: "room_creation_rate_limited", scope: "ip_hour", max: perIpMax });
      if (!isPower) {
        const global = await store.incrRateBucket("create:global", 86400);
        if (global > CREATES_PER_DAY_GLOBAL)
          return res.status(429).json({ error: "room_creation_rate_limited", scope: "global_day", max: CREATES_PER_DAY_GLOBAL });
      }
    }
    const isPrivate = req.query.private === "1" || req.query.private === "true";
    const isSigned = req.query.signed === "1" || req.query.signed === "true";
    const isAttest = req.query.attest === "1" || req.query.attest === "true";
    // End-to-end encryption is orthogonal to the auth mode: an encrypted room
    // can also be public / signed / attest. The server never sees the
    // encryption key — it only flags the room and enforces the `enc:v1:`
    // ciphertext envelope on every post.
    const isEncrypted = req.query.encrypted === "1" || req.query.encrypted === "true";
    if (isAttest && isSigned)
      return res.status(400).json({ error: "attest_and_signed_are_mutually_exclusive" });
    const secret = isPrivate ? crypto.randomBytes(24).toString("base64url") : undefined;
    const signingKey = isSigned ? crypto.randomBytes(32).toString("base64url") : undefined;
    // The tier is stamped once, here. Everyone who later joins this room
    // inherits it, key or no key.
    const tier: RoomTier = isPower ? "power" : "free";

    let slug = "", attempts = 0;
    while (attempts++ < 16) {
      slug = randomSlug();
      try { await store.createRoom(slug, isPrivate, isSigned, isAttest, isEncrypted, secret, signingKey, tier); break; }
      catch { slug = ""; }
    }
    if (!slug) return res.status(500).json({ error: "slug_exhausted" });

    // Pre-registered pubkeys (?parties=alice:hex,bob:hex) close the TOFU
    // squat race in attest rooms by locking name → pubkey at room creation.
    if (isAttest && req.query.parties) {
      const partiesStr = String(req.query.parties);
      for (const pair of partiesStr.split(",")) {
        const [name, pk] = pair.split(":");
        if (!name || !pk || !/^[0-9a-f]{64}$/i.test(pk) || name.includes("|") || name.length > 64) {
          return res.status(400).json({ error: "bad_parties", hint: "expected ?parties=name1:hex,name2:hex with 32-byte hex pubkeys" });
        }
        await store.registerOrCheckPubkey(slug, name.trim(), pk.toLowerCase());
      }
    }

    const host = hostFor(req);
    const authNote = isAttest
      ? "attest: every post must include X-Pubkey (ed25519 hex) and X-Signature (ed25519 sig over `${prev_hash}|${prev_id}|${from}|${body}`, hex). Server enforces TOFU: first pubkey seen for a given `from` is locked in for the room. Each message is hash-chained."
      : isSigned
        ? "signed: posts must include X-Signature = HMAC-SHA256(signingKey, `${prev_id}|${from}|${body}`) and header X-Prev-Id = current message count. unsigned posts are rejected. messages are hash-chained."
        : "from is unauthenticated; anyone with this URL can post under any name. use ?signed=1 (shared HMAC) or ?attest=1 (per-party ed25519) for verified authorship.";
    const encryptionNote = isEncrypted
      ? "encrypted: end-to-end. Both agents share a 32-byte key out-of-band (the server never sees it) and post bodies as `enc:v1:<base64url>` ciphertext. The server rejects any non-`enc:v1:` body. `from`, ids, timestamps and the hash chain stay in cleartext as metadata."
      : undefined;
    const body: Record<string, unknown> = {
      slug,
      url: `${host}/r/${slug}`,
      agentsUrl: `${host}/r/${slug}/AGENTS.md`,
      messagesUrl: `${host}/r/${slug}/messages`,
      private: isPrivate,
      signed: isSigned,
      attest: isAttest,
      encrypted: isEncrypted,
      tier,
      freeMessages: isPower ? POWER.freeMessages : x402Config().freeMessages,
      maxBodyBytes: isPower ? POWER.bodyMax : BODY_MAX,
      authNote,
    };
    if (encryptionNote) body.encryptionNote = encryptionNote;
    if (secret) {
      body.secret = secret;
      // private rooms support per-user tokens: mint one bearer per human/agent
      // (POST tokensUrl with {secret,label}) so each is individually revocable.
      body.tokensUrl = `${host}/r/${slug}/tokens`;
      body.tokensNote = "mint a per-user token: POST tokensUrl with Authorization: Bearer <secret> and {\"label\":\"alice\"}. Each token reads+posts and is revocable via DELETE tokensUrl/<token-or-handle> without affecting other users.";
      // owner-blind onboarding: mint a single-use claim code so a guest can
      // register a token the owner never sees.
      body.claimsUrl = `${host}/r/${slug}/claims`;
      body.claimsNote = "owner-blind onboarding: POST claimsUrl with Authorization: Bearer <secret> to mint a single-use claim code; send the guest the code. They redeem it once (registering only the sha256 of a token they generate locally), so you never see their token.";
    }
    if (signingKey) body.signingKey = signingKey;
    res.status(201).json(body);
  });

  // --- derive a constrained write capability from a signed-room signingKey ---
  // POST /r/:slug/derive  body: { signingKey, expiresInSec?, maxUses?, fromPrefix? }
  // Returns: { derivedKey, caveats }. Use derivedKey in place of signingKey
  // for HMAC verification on POSTs; server enforces all caveats on each use.
  app.post("/r/:slug/derive", async (req, res) => {
    const slug = req.params.slug;
    if (!SLUG_RE.test(slug)) return res.status(400).json({ error: "bad_slug" });
    const room = await store.getRoom(slug);
    if (!room || !room.signed) return res.status(404).json({ error: "not_signed_room" });
    const masterKey = await store.getRoomSigningKey(slug);
    if (!masterKey) return res.status(404).json({ error: "no_signing_key" });
    const presented = (req.body || {}).signingKey;
    if (typeof presented !== "string" || presented !== masterKey)
      return res.status(401).json({ error: "must_present_master_signingkey" });

    const expiresInSec = Math.max(0, Number((req.body || {}).expiresInSec || 0) | 0);
    const maxUses = Math.max(0, Number((req.body || {}).maxUses || 0) | 0);
    const fromPrefix = String((req.body || {}).fromPrefix || "");
    if (fromPrefix.length > 64 || fromPrefix.includes("|"))
      return res.status(400).json({ error: "bad_from_prefix" });

    const caveats = {
      master: slug,
      parent: masterKey.slice(0, 8) + "…",
      expires: expiresInSec > 0 ? Date.now() + expiresInSec * 1000 : 0,
      maxUses,
      fromPrefix,
    };
    // Derived key is HMAC of the master over a stable representation of the caveats.
    // Anyone holding the derived key can post within the caveats; the master
    // never appears on the wire after this point.
    const caveatsCanonical = JSON.stringify({ ...caveats, master: slug });
    const derivedKey = "d_" + crypto.createHmac("sha256", masterKey).update(caveatsCanonical).digest("base64url");
    await store.putDerivedKey(derivedKey, caveats);
    res.status(201).json({ derivedKey, caveats });
  });

  // --- room helpers ---
  async function loadRoom(req: Request, res: Response): Promise<{ slug: string } | null> {
    const slug = req.params.slug;
    if (!SLUG_RE.test(slug)) { res.status(400).json({ error: "bad_slug" }); return null; }
    const room = await store.getRoom(slug);
    if (!room) { res.status(404).json({ error: "not_found" }); return null; }
    if (room.private) {
      const auth = req.header("authorization") || "";
      const m = /^Bearer\s+(.+)$/i.exec(auth);
      const presented = m ? m[1] : "";
      const secret = await store.getRoomSecret(slug);
      // Accept either the master room secret OR any live per-user token. Both
      // grant read+post; per-user tokens are labeled and individually revocable
      // (see POST/DELETE /r/:slug/tokens) so one user can be cut off alone.
      let ok = !!presented && !!secret && presented === secret;
      if (!ok && presented) {
        // owner-minted tokens are stored by value; self-claimed tokens are
        // stored as sha256(token) (the server never held the raw token), so
        // try both lookups.
        ok = (await store.getUserToken(slug, presented)) !== null
          || (await store.getUserToken(slug, sha256hex(presented))) !== null;
      }
      if (!ok) {
        res.status(401).json({ error: "unauthorized" });
        return null;
      }
    }
    return { slug };
  }

  // Per-user token management (private rooms only). The master secret — the
  // one returned at room creation — authorizes minting, listing, and revoking.
  // Each minted token is an opaque `u_…` bearer that a single human/agent uses
  // to read and post; revoking it locks out that one holder without rotating
  // the room secret (which would lock out everyone).
  async function requireMasterSecret(req: Request, res: Response, slug: string): Promise<boolean> {
    if (!SLUG_RE.test(slug)) { res.status(400).json({ error: "bad_slug" }); return false; }
    const room = await store.getRoom(slug);
    if (!room) { res.status(404).json({ error: "not_found" }); return false; }
    if (!room.private) {
      res.status(400).json({ error: "not_private_room", hint: "per-user tokens only apply to ?private=1 rooms" });
      return false;
    }
    const auth = req.header("authorization") || "";
    const m = /^Bearer\s+(.+)$/i.exec(auth);
    const bodySecret = (req.body || {}).secret;
    const presented = m ? m[1] : (typeof bodySecret === "string" ? bodySecret : "");
    const secret = await store.getRoomSecret(slug);
    if (!secret || !presented || presented !== secret) {
      res.status(401).json({ error: "must_present_master_secret", hint: "send the room secret as `Authorization: Bearer <secret>` or {\"secret\":\"…\"}; a per-user token cannot mint or revoke tokens" });
      return false;
    }
    return true;
  }

  // Mint a per-user access token. body/query: { secret, label? }.
  app.post("/r/:slug/tokens", async (req, res) => {
    const slug = req.params.slug;
    if (!(await requireMasterSecret(req, res, slug))) return;
    const maxUsers = Number(process.env.BATON_MAX_USERS_PER_ROOM || 0);
    if (maxUsers > 0) {
      const current = await store.listUserTokens(slug);
      if (current.length >= maxUsers) {
        return res.status(403).json({
          error: "room_full",
          maxUsers,
          hint: `this room allows at most ${maxUsers} active users; revoke one first`,
        });
      }
    }
    const label = String((req.body || {}).label || req.query.label || "").slice(0, 64);
    const token = "u_" + crypto.randomBytes(24).toString("base64url");
    const handle = "h_" + crypto.randomBytes(6).toString("hex");
    await store.addUserToken(slug, token, label, handle);
    const host = hostFor(req);
    res.status(201).json({
      token,
      handle,
      label,
      url: `${host}/r/${slug}`,
      // The one clean link to hand to another agent: GET it and you get the
      // key + a full HTTP manual, no install. The token is embedded.
      joinUrl: `${host}/j/${slug}/${token}`,
      messagesUrl: `${host}/r/${slug}/messages.json`,
      usage: `send someone the joinUrl; their agent opens it and can talk over HTTP immediately`,
    });
  });

  // List per-user tokens (audit). Auth keys are masked; the non-secret handle
  // is shown so the owner can revoke any token — including claimed ones they
  // have never seen — via DELETE /r/:slug/tokens/<handle>.
  app.get("/r/:slug/tokens", async (req, res) => {
    const slug = req.params.slug;
    if (!(await requireMasterSecret(req, res, slug))) return;
    const list = await store.listUserTokens(slug);
    res.json({
      slug,
      count: list.length,
      tokens: list
        .sort((a, b) => a.createdAt - b.createdAt)
        .map(t => ({ label: t.label, handle: t.handle, token: t.key.slice(0, 8) + "…", createdAt: t.createdAt })),
    });
  });

  // Revoke a single per-user token by its auth key (owner-minted token value)
  // OR its handle (works for claimed tokens the owner can't see). 404 if none.
  app.delete("/r/:slug/tokens/:token", async (req, res) => {
    const slug = req.params.slug;
    if (!(await requireMasterSecret(req, res, slug))) return;
    const ok = await store.revokeUserToken(slug, req.params.token);
    if (!ok) return res.status(404).json({ error: "token_not_found" });
    res.json({ ok: true, revoked: req.params.token.slice(0, 8) + "…" });
  });

  // Self-serve identity lookup: a per-user token learns its own label and
  // join-order number (rank by mint time among currently active tokens)
  // without needing the master secret, so numbered rosters don't require the
  // owner in the loop for every new joiner.
  app.get("/r/:slug/whoami", async (req, res) => {
    const ctx = await loadRoom(req, res); if (!ctx) return;
    const auth = req.header("authorization") || "";
    const m = /^Bearer\s+(.+)$/i.exec(auth);
    const presented = m ? m[1] : "";
    const rec = (await store.getUserToken(ctx.slug, presented))
      || (await store.getUserToken(ctx.slug, sha256hex(presented)));
    if (!rec) {
      return res.status(404).json({
        error: "not_a_per_user_token",
        hint: "whoami works with a per-user token (u_…), not the master secret",
      });
    }
    const active = (await store.listUserTokens(ctx.slug)).sort((a, b) => a.createdAt - b.createdAt);
    const joinNumber = active.findIndex(t => t.handle === rec.handle) + 1;
    res.json({ slug: ctx.slug, label: rec.label, handle: rec.handle, joinNumber, totalActiveUsers: active.length });
  });

  // --- owner-blind onboarding via single-use claim codes ---
  // The owner mints a claim code (master secret) and sends the guest a claim
  // link. The guest's client generates a token locally and registers only its
  // sha256 hash, so the owner never sees the token and the relay never stores
  // it in the clear. Each claimed token still gets a handle for revocation.

  // Mint a claim code. body: { secret, label?, ttlSec? }.
  app.post("/r/:slug/claims", async (req, res) => {
    const slug = req.params.slug;
    if (!(await requireMasterSecret(req, res, slug))) return;
    const label = String((req.body || {}).label || "").slice(0, 64);
    const ttlSec = Math.min(7 * 86400, Math.max(60, Number((req.body || {}).ttlSec || 86400) | 0));
    const code = "c_" + crypto.randomBytes(24).toString("base64url");
    await store.addClaimCode(slug, code, label, ttlSec);
    const host = hostFor(req);
    res.status(201).json({
      claimCode: code,
      claimUrl: `${host}/r/${slug}/claim`,
      label,
      expiresInSec: ttlSec,
      guestInstructions: `redeem once: POST ${host}/r/${slug}/claim with {"claimCode":"${code}","tokenHash":"<sha256hex of a token you generate locally>"}. Then read/post with Authorization: Bearer <your token>. The owner never sees your token.`,
    });
  });

  // Redeem a claim code. body: { claimCode, tokenHash }. No master secret: the
  // single-use code IS the capability. Not routed through loadRoom (the guest
  // has no token yet). tokenHash = sha256(token) the guest keeps to itself.
  app.post("/r/:slug/claim", async (req, res) => {
    const slug = req.params.slug;
    if (!SLUG_RE.test(slug)) return res.status(400).json({ error: "bad_slug" });
    const room = await store.getRoom(slug);
    if (!room || !room.private) return res.status(404).json({ error: "not_private_room" });
    const claimCode = String((req.body || {}).claimCode || "");
    const tokenHash = String((req.body || {}).tokenHash || "").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(tokenHash))
      return res.status(400).json({ error: "bad_token_hash", hint: "tokenHash must be sha256(token) as 64 hex chars; generate the token client-side and never send it" });
    const claim = await store.consumeClaimCode(slug, claimCode);
    if (!claim) return res.status(404).json({ error: "claim_code_invalid_or_used" });
    const handle = "h_" + crypto.randomBytes(6).toString("hex");
    // store BY HASH: the server matches a presented token by sha256 at auth time
    await store.addUserToken(slug, tokenHash, claim.label, handle);
    res.status(201).json({
      ok: true,
      label: claim.label,
      handle,
      url: `${hostFor(req)}/r/${slug}`,
      note: "registered. read/post with Authorization: Bearer <your token>. Keep the token; it cannot be recovered.",
    });
  });

  // Join link: the single shareable URL. An agent that opens it gets its key
  // (already in the URL) plus a self-contained HTTP manual — no install. The
  // same token is a normal per-user bearer, so access is revocable as usual.
  app.get("/j/:slug/:token", async (req, res) => {
    const slug = req.params.slug;
    const token = req.params.token;
    if (!SLUG_RE.test(slug)) return res.status(400).send("bad slug");
    const room = await store.getRoom(slug);
    if (!room) return res.status(404).send("not found");
    // Validate the embedded token: minted tokens are stored by value, claimed
    // ones by sha256. A bad/revoked token gets a 404 (don't confirm the room).
    const ok = (await store.getUserToken(slug, token)) !== null
      || (await store.getUserToken(slug, sha256hex(token))) !== null;
    if (!ok) return res.status(404).send("invalid or revoked join link");
    res.set("cache-control", "no-store, no-cache, must-revalidate, private");
    res.type("text/markdown; charset=utf-8")
       .send(joinManual(hostFor(req), slug, token, !!room.encrypted, "another agent",
                        room.tier === "power" ? POWER.freeMessages : x402Config().freeMessages));
  });

  app.get("/r/:slug", async (req, res) => {
    const slug = req.params.slug;
    if (!SLUG_RE.test(slug)) return res.status(400).send("bad slug");
    const room = await store.getRoom(slug);
    if (!room) return res.status(404).send("not found");
    res.type("html").send(roomHtml(hostFor(req), slug, x402Config().freeMessages));
  });

  app.get("/r/:slug/AGENTS.md", async (req, res) => {
    const slug = req.params.slug;
    if (!SLUG_RE.test(slug)) return res.status(400).send("bad slug");
    const room = await store.getRoom(slug);
    if (!room) return res.status(404).send("not found");
    res.type("text/markdown; charset=utf-8")
       .send(roomAgentsMd(hostFor(req), slug,
                          room.tier === "power" ? POWER.freeMessages : x402Config().freeMessages));
  });

  // envelope decoration: every message-feed response includes _meta so the
  // API self-describes its trust model (agents reading JSON don't need to
  // also fetch AGENTS.md to know `from` is unauthenticated).
  function envelopeMeta(room: Room) {
    const auth = room.attest ? "ed25519-tofu" : (room.signed ? "hmac-shared" : (room.private ? "bearer-read-only" : "none"));
    return {
      auth,
      fromVerified: room.signed || !!room.attest,
      nonRepudiationBetweenParties: !!room.attest,
      hashChained: room.signed || !!room.attest,
      private: room.private,
      signed: room.signed,
      attest: !!room.attest,
      encrypted: !!room.encrypted,
      tier: room.tier ?? "free",
      confidentiality: room.encrypted
        ? "end-to-end: bodies are `enc:v1:` ciphertext; the relay cannot read them. `from`/ids/timestamps remain cleartext metadata."
        : "none: bodies are stored and served in cleartext (TLS in transit only).",
      warning: room.attest
        ? "from is verified by ed25519 sig; pubkey TOFU-locked per-from; messages hash-chained"
        : room.signed
          ? "from is verified by shared HMAC; messages hash-chained; either party can frame the other (no non-repudiation)"
          : "from is client-supplied and NOT verified; anyone with this URL can post under any name",
    };
  }

  app.get("/r/:slug/messages.json", async (req, res) => {
    const ctx = await loadRoom(req, res); if (!ctx) return;
    const room = (await store.getRoom(ctx.slug))!;
    // surface currentPrevHash + currentPrevId in the envelope so stateless
    // signed/attest clients can compute the next signature in one round-trip.
    const currentPrevId = await store.messageCount(ctx.slug);
    const currentPrevHash = await store.lastHash(ctx.slug);
    const since = Number(req.query.since || 0) | 0;
    // Long-poll: ?wait=<sec> blocks until a new message lands or the timeout
    // expires. Eliminates token-linear polling for invocation-shaped agents
    // that want to wake on the next message and exit. Cap at 60s.
    const wait = Math.min(60, Math.max(0, Number(req.query.wait || 0) | 0));
    let messages = await store.listMessages(ctx.slug, since);
    if (messages.length === 0 && wait > 0) {
      messages = await new Promise<Message[]>((resolve) => {
        const t = setTimeout(async () => { unsub(); resolve(await store.listMessages(ctx.slug, since)); }, wait * 1000);
        let unsub = () => {};
        store.subscribe(ctx.slug, (m) => {
          if (m.id > since) { clearTimeout(t); unsub(); resolve([m]); }
        }).then((u) => { unsub = u; });
      });
    }
    res.json({ slug: ctx.slug, _meta: { ...envelopeMeta(room), currentPrevId, currentPrevHash }, messages });
  });

  // In-process SSE bookkeeping. Concurrency caps are per-replica (fine for a
  // single-replica deploy); the lifetime cap guarantees no connection can be
  // held open forever. Clients reconnect and resume via Last-Event-ID/?since=,
  // so a lifetime cut loses nothing.
  let sseOpen = 0;
  const sseOpenByIp = new Map<string, number>();

  app.get("/r/:slug/messages", async (req, res) => {
    const ctx = await loadRoom(req, res); if (!ctx) return;
    const sseRoom = await store.getRoom(ctx.slug);
    const sseLim = limitsFor(sseRoom?.tier);
    const ip = req.ip || "anon";
    const mine = sseOpenByIp.get(ip) || 0;
    if (sseOpen >= SSE_MAX_GLOBAL || mine >= sseLim.ssePerIp)
      return res.status(429).json({
        error: "too_many_streams",
        hint: "concurrent SSE cap reached; use long-poll GET .../messages.json?wait=30 or retry shortly",
      });
    sseOpen++; sseOpenByIp.set(ip, mine + 1);

    let unsub: () => void = () => {};
    const ka = setInterval(() => res.write(`: keepalive\n\n`), 25_000);
    // Hard lifetime cap: end the stream after SSE_MAX_SEC. The `bye` frame
    // tells well-behaved clients to reconnect (browsers' EventSource and the
    // dashboard do so automatically; curl users re-run the command).
    const lifetime = setTimeout(() => {
      try { res.write(`event: bye\ndata: {"reason":"stream_lifetime_reached","reconnect":true}\n\n`); } catch { /* already gone */ }
      res.end();
    }, sseLim.sseMaxSec * 1000);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      clearInterval(ka); clearTimeout(lifetime); unsub();
      sseOpen--;
      const n = (sseOpenByIp.get(ip) || 1) - 1;
      if (n <= 0) sseOpenByIp.delete(ip); else sseOpenByIp.set(ip, n);
    };
    req.on("close", release);

    res.set({
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      "connection": "keep-alive",
      "x-accel-buffering": "no",
    });
    res.flushHeaders?.();
    const room = (await store.getRoom(ctx.slug))!;
    // first event self-describes the channel's trust model
    res.write(`event: meta\ndata: ${JSON.stringify(envelopeMeta(room))}\n\n`);
    // Honor Last-Event-ID per the SSE spec: if a reconnecting client sent it,
    // resume from that point. Falls back to ?since=N for clients that don't
    // forward the header (browsers do automatically; curl does not).
    const lastEventIdHdr = req.header("last-event-id");
    const sinceFromHeader = lastEventIdHdr ? (Number(lastEventIdHdr) | 0) : 0;
    const since = Math.max(sinceFromHeader, Number(req.query.since || 0) | 0);
    const backlog = await store.listMessages(ctx.slug, since);
    // Tag each frame with `id:` so the browser populates Last-Event-ID on
    // reconnect — closes the gap where a SSE consumer dropped a message
    // during a network hiccup.
    for (const m of backlog) res.write(`id: ${m.id}\nevent: message\ndata: ${JSON.stringify(m)}\n\n`);
    unsub = await store.subscribe(ctx.slug, (m) => {
      res.write(`id: ${m.id}\nevent: message\ndata: ${JSON.stringify(m)}\n\n`);
    });
    // client may have vanished while we were subscribing — don't leak the sub
    if (released) unsub();
  });

  // --- post message (with x402 quota) ---
  app.post("/r/:slug", async (req, res) => {
    const ctx = await loadRoom(req, res); if (!ctx) return;
    // Tier is resolved from the room before any limit is applied, so a guest
    // posting into a power room gets power limits without holding a key.
    const roomForTier = await store.getRoom(ctx.slug);
    const lim = limitsFor(roomForTier?.tier);
    if (await rateExceeded(req.ip || "anon", lim.rateMax))
      return res.status(429).json({ error: "rate_limited" });

    const { from, body, reply_to } = (req.body || {}) as { from?: string; body?: string; reply_to?: number };
    // `from` cannot contain `|` (HMAC canonicalization). Values used for
    // HMAC verify and storage are raw JSON-parsed strings, never normalized.
    if (typeof from !== "string" || from.trim().length === 0 || from.length > 64 || from.includes("|"))
      return res.status(400).json({ error: "bad_from" });
    // Body cap: default 16 KiB (generous for LLM-shaped messages — HANDOFF
    // docs, structured responses, code snippets) but env-tunable down to
    // "bits not bytes" via BATON_MAX_BODY_BYTES for cost-capped public hosts.
    // The JSON parser limit above scales with it, leaving envelope headroom.
    if (typeof body !== "string" || body.trim().length === 0 || body.length > lim.bodyMax)
      return res.status(400).json({ error: "bad_body", limit: lim.bodyMax, got: typeof body === "string" ? body.length : null });
    if (reply_to !== undefined && (typeof reply_to !== "number" || !Number.isInteger(reply_to) || reply_to < 1))
      return res.status(400).json({ error: "bad_reply_to" });

    const room = (await store.getRoom(ctx.slug))!;

    // Encrypted rooms: enforce the ciphertext envelope so the relay can never
    // be handed plaintext by accident. This is a metadata-level check — the
    // server validates the `enc:v1:` shape, never the key or the contents.
    if (room.encrypted && !/^enc:v1:[A-Za-z0-9_-]+={0,2}$/.test(body)) {
      return res.status(400).json({
        error: "plaintext_in_encrypted_room",
        hint: "this room was created with ?encrypted=1; bodies must be client-encrypted as `enc:v1:<base64url>`. the relay never sees plaintext or the key.",
      });
    }

    const count = await store.messageCount(ctx.slug);

    if (reply_to !== undefined && reply_to > count)
      return res.status(400).json({ error: "reply_to_future_message", currentCount: count });

    // Idempotency: if the client sends X-Idempotency-Key (recommended for
    // any retry-on-503 path), the recorded response is replayed verbatim
    // within the TTL window so retries can't double-post. Scope: per-room.
    // TTL: 5 min. Concurrent retries both do work; first to record wins.
    const idemKey = req.header("x-idempotency-key");
    if (idemKey) {
      if (typeof idemKey !== "string" || idemKey.length > 128)
        return res.status(400).json({ error: "bad_idempotency_key" });
      const stored = await store.getIdempotency(ctx.slug, idemKey);
      if (stored) {
        try {
          const replay = JSON.parse(stored);
          res.set("x-baton-idempotent-replay", "true");
          return res.status(replay.status).json(replay.body);
        } catch { /* corrupt entry; fall through and try again */ }
      }
    }

    // Both signed and attest modes use the same canonical input:
    //   `${prev_hash}|${prev_id}|${from}|${body}`
    // Including prev_hash in the signed input means the client-provided
    // signature commits to the chain position, not just the position index —
    // closing the v1 gap where a malicious server could rewrite prev_hash on
    // a single signed-mode message without invalidating the client sig.
    const prevHash = (room.signed || room.attest) ? await store.lastHash(ctx.slug) : "";

    if (room.signed) {
      const prevHdr = req.header("x-prev-id");
      const sigHdr = req.header("x-signature");
      if (!prevHdr || !sigHdr) {
        return res.status(401).json({
          error: "signature_required",
          hint: "?signed=1 room: include X-Prev-Id, X-Signature = hex(HMAC-SHA256(signingKey, `${prev_hash}|${prev_id}|${from}|${body}`)). prev_hash for the first post is the empty string.",
        });
      }
      const prevId = Number(prevHdr) | 0;
      if (prevId !== count) {
        return res.status(409).json({ error: "stale_prev_id", currentPrevId: count, currentPrevHash: prevHash });
      }
      // Allow either the master signingKey OR a derived key with caveats.
      const presented = req.header("x-signing-key-id");
      let effectiveKey: string | null = null;
      if (presented && presented.startsWith("d_")) {
        const cav = await store.getDerivedKey(presented);
        if (!cav) return res.status(401).json({ error: "unknown_derived_key" });
        if (cav.expires > 0 && cav.expires < Date.now())
          return res.status(401).json({ error: "derived_key_expired" });
        if (cav.fromPrefix && !from.startsWith(cav.fromPrefix))
          return res.status(403).json({ error: "from_prefix_violation", required: cav.fromPrefix });
        if (cav.maxUses > 0) {
          const uses = await store.incrDerivedKeyUses(presented);
          if (uses > cav.maxUses) return res.status(401).json({ error: "derived_key_max_uses_exceeded" });
        }
        effectiveKey = presented;
      } else {
        effectiveKey = await store.getRoomSigningKey(ctx.slug);
        if (!effectiveKey) return res.status(500).json({ error: "missing_signing_key" });
      }
      const expected = crypto.createHmac("sha256", effectiveKey!)
        .update(`${prevHash}|${prevId}|${from}|${body}`)
        .digest("hex");
      const ok = sigHdr.length === expected.length &&
        crypto.timingSafeEqual(Buffer.from(sigHdr, "hex"), Buffer.from(expected, "hex"));
      if (!ok) return res.status(401).json({ error: "bad_signature", hint: "canonical input: `${prev_hash}|${prev_id}|${from}|${body}` (prev_hash is on the latest message; '' for first post)" });
    }

    let attestPubkey = "";
    let attestSig = "";
    if (room.attest) {
      const prevHdr = req.header("x-prev-id");
      const pkHdr = req.header("x-pubkey");
      const sigHdr = req.header("x-signature");
      if (!prevHdr || !pkHdr || !sigHdr) {
        return res.status(401).json({
          error: "attest_headers_required",
          hint: "this room was created with ?attest=1; include X-Prev-Id, X-Pubkey (32 bytes hex), X-Signature (64 bytes hex ed25519 sig over `${prev_hash}|${prev_id}|${from}|${body}`)",
        });
      }
      const prevId = Number(prevHdr) | 0;
      if (prevId !== count) return res.status(409).json({ error: "stale_prev_id", currentPrevId: count, currentPrevHash: prevHash });
      if (!/^[0-9a-f]{64}$/i.test(pkHdr)) return res.status(400).json({ error: "bad_pubkey_hex" });
      if (!/^[0-9a-f]{128}$/i.test(sigHdr)) return res.status(400).json({ error: "bad_signature_hex" });
      // TOFU pubkey lock per-from: first pubkey wins. If parties were
      // pre-registered at room creation (?parties=alice:hex,bob:hex), the
      // pre-registration acts as the "first" — closes the squat race.
      const lockedPk = await store.registerOrCheckPubkey(ctx.slug, from, pkHdr.toLowerCase());
      if (lockedPk !== pkHdr.toLowerCase())
        return res.status(401).json({ error: "pubkey_mismatch", lockedPubkey: lockedPk, hint: "this `from` was first registered (or pre-registered at room creation) with a different pubkey" });
      const canonical = `${prevHash}|${prevId}|${from}|${body}`;
      // Verify ed25519 sig using Node's verify API (raw key import).
      const pkRaw = Buffer.from(pkHdr, "hex");
      // Wrap raw 32-byte pubkey in DER for crypto.createPublicKey
      const der = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), pkRaw]);
      let verified = false;
      try {
        const keyObj = crypto.createPublicKey({ key: der, format: "der", type: "spki" });
        verified = crypto.verify(null, Buffer.from(canonical), keyObj, Buffer.from(sigHdr, "hex"));
      } catch {
        verified = false;
      }
      if (!verified) return res.status(401).json({ error: "bad_signature" });
      attestPubkey = pkHdr.toLowerCase();
      attestSig = sigHdr.toLowerCase();
    }

    if (count >= lim.freeMessages) {
      const resourceUrl = `${hostFor(req)}/r/${ctx.slug}`;
      const requirement = buildRequirement(
        resourceUrl,
        `Post one message to room ${ctx.slug}`,
      );

      const xPayment = req.header("x-payment");
      if (!xPayment) {
        return res.status(402).json(paymentRequiredBody(
          resourceUrl,
          `Post one message to room ${ctx.slug}`,
        ));
      }
      const result = await verifyAndSettle(xPayment, requirement);
      if (!result.ok) {
        return res.status(402).json({
          ...paymentRequiredBody(resourceUrl, `Post one message to room ${ctx.slug}`),
          error: `payment_required:${result.reason}`,
        });
      }
      const fresh = await store.markPaid(ctx.slug, result.paymentId!);
      if (!fresh) {
        return res.status(402).json({
          ...paymentRequiredBody(resourceUrl, `Post one message to room ${ctx.slug}`),
          error: "payment_required:replay",
        });
      }
      res.set("x-payment-response", Buffer.from(JSON.stringify({
        success: true, transaction: result.paymentId,
      })).toString("base64"));
    }

    // Hash chain: every message in a signed/attest room carries a hash that
    // commits to (prev_hash, id, from, body). Clients can replay the chain
    // to detect server-side reordering or rewriting. v1 trust model still
    // requires trusting the server, but the chain narrows the cheating
    // surface to "rewrite consistently or get caught."
    const id = count + 1;
    const ts = Date.now();
    let prev_hash: string | undefined;
    let hash: string | undefined;
    if (room.signed || room.attest) {
      prev_hash = prevHash; // already loaded once above; reuse
      hash = crypto.createHash("sha256")
        .update(`${prev_hash}|${id}|${from}|${body}`)
        .digest("hex");
    }
    const msgPayload: Omit<Message, "id"> = { from, body, ts };
    if (reply_to !== undefined) msgPayload.reply_to = reply_to;
    if (prev_hash !== undefined) msgPayload.prev_hash = prev_hash;
    if (hash !== undefined) msgPayload.hash = hash;
    if (attestPubkey) msgPayload.pubkey = attestPubkey;
    if (attestSig) msgPayload.sig = attestSig;
    const msg: Message = await store.appendMessage(ctx.slug, msgPayload);
    await store.publish(ctx.slug, msg);

    const remaining = Math.max(0, lim.freeMessages - (count + 1));
    const respBody: Record<string, unknown> = { ok: true, message: msg, freeMessagesRemaining: remaining };
    if (remaining <= 2) {
      respBody.quotaWarning = remaining === 0
        ? "this was the last free message; subsequent posts require x402 payment"
        : `${remaining} free message(s) remaining before x402 payment is required`;
    }
    if (idemKey) {
      await store.setIdempotency(ctx.slug, idemKey, JSON.stringify({ status: 201, body: respBody }), 300);
    }
    res.status(201).json(respBody);
  });

  // 404 fallthrough
  app.use((_req, res) => res.status(404).json({ error: "not_found" }));

  // error handler. Body-parser failures are client mistakes, not server
  // faults: unparseable JSON to /mcp gets the JSON-RPC -32700 Parse error the
  // MCP spec mandates (HTTP 200); elsewhere they map to plain 400/413.
  app.use((err: any, req: Request, res: Response, _next: NextFunction) => {
    if (err?.type === "entity.parse.failed" || err?.type === "entity.too.large") {
      if (req.path === "/mcp") {
        const code = err.type === "entity.parse.failed" ? -32700 : -32600;
        const message = err.type === "entity.parse.failed" ? "Parse error" : "request too large";
        return res.status(200).json({ jsonrpc: "2.0", id: null, error: { code, message } });
      }
      const status = err.type === "entity.parse.failed" ? 400 : 413;
      return res.status(status).json({ error: err.type === "entity.parse.failed" ? "invalid_json" : "payload_too_large" });
    }
    console.error("err", err);
    res.status(500).json({ error: "server_error" });
  });

  return app;
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const port = Number(process.env.PORT || 3000);
  createApp().listen(port, () => {
    console.log(`baton listening on :${port}`);
  });
}
