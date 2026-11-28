import express from "express";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import { createHash, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { menu } from "./menu.js";
import {
  reservationSchema,
  orderSchema,
  reservationTimestamp,
  requestIdSchema,
  statusSchema,
} from "./validation.js";
const digest = (value) => createHash("sha256").update(value).digest();
export function createApp({
  repo,
  adminKey,
  production = false,
  rateLimitMax = 20,
}) {
  if (!adminKey || adminKey.length < 32 || adminKey.startsWith("replace-"))
    throw new Error(
      "Set ADMIN_API_KEY to a random secret of at least 32 characters.",
    );
  const app = express();
  // Render is the only trusted reverse-proxy hop. Local development trusts none.
  if (production) app.set("trust proxy", 1);
  app.disable("x-powered-by");
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", "'unsafe-inline'"],
          styleSrc: [
            "'self'",
            "'unsafe-inline'",
            "https://fonts.googleapis.com",
          ],
          imgSrc: ["'self'", "data:", "https://images.unsplash.com"],
          fontSrc: ["'self'", "https://fonts.gstatic.com"],
          connectSrc: ["'self'"],
          upgradeInsecureRequests: production ? [] : null,
        },
      },
      strictTransportSecurity: production,
    }),
  );
  app.use("/api", (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  app.use("/api", (req, res, next) => {
    if (
      ["POST", "PATCH", "DELETE"].includes(req.method) &&
      !req.is("application/json")
    )
      return res.status(415).json({ error: "Send application/json." });
    if (req.get("Sec-Fetch-Site") === "cross-site")
      return res
        .status(403)
        .json({ error: "Cross-site API requests are not allowed." });
    next();
  });
  app.use(express.json({ limit: "16kb" }));
  app.get("/api/health", async (_req, res) => {
    try {
      await repo.health();
      res.json({ status: "ok" });
    } catch {
      res.status(503).json({ status: "unavailable" });
    }
  });
  app.get("/api/menu", (_req, res) =>
    res.json({ items: menu, currency: "INR" }),
  );
  const limiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: rateLimitMax,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { error: "Too many requests. Please try again in 15 minutes." },
  });
  const submit = (kind) => async (req, res) => {
    const key = requestIdSchema.safeParse(req.get("Idempotency-Key"));
    if (!key.success)
      return res
        .status(400)
        .json({ error: "A UUID Idempotency-Key header is required." });
    const parsed = (
      kind === "reservation" ? reservationSchema : orderSchema
    ).safeParse(req.body);
    if (!parsed.success)
      return res
        .status(400)
        .json({
          error: "Please check your details.",
          fields: parsed.error.issues.map((i) => ({
            field: i.path.join("."),
            message: i.message,
          })),
        });
    const details = parsed.data;
    if (kind === "reservation") {
      const when = reservationTimestamp(details).getTime();
      if (when <= Date.now() || when > Date.now() + 180 * 86400000)
        return res
          .status(400)
          .json({
            error:
              "Choose a future reservation within the next 180 days (India time).",
          });
    }
    const hash = digest(JSON.stringify({ kind, details })).toString("hex");
    let total;
    if (kind === "order") {
      details.items = details.items.map((item) => ({
        ...item,
        name: menu.find((d) => d.id === item.id).name,
        unitPrice: menu.find((d) => d.id === item.id).price,
      }));
      total = details.items.reduce(
        (sum, item) => sum + item.unitPrice * item.quantity,
        0,
      );
      details.fulfilment = "pickup";
      details.payment = "pay_at_restaurant";
    }
    const result = await repo.create({
      id: key.data,
      kind,
      hash,
      details,
      total,
    });
    if (result.row.payload_hash !== hash || result.row.kind !== kind)
      return res
        .status(409)
        .json({
          error:
            "This submission key was already used for different details. Start a new request.",
        });
    res
      .status(result.created ? 201 : 200)
      .json({
        id: result.row.id,
        status: result.row.status,
        ...(kind === "order"
          ? { subtotal: result.row.total_rupees, currency: "INR" }
          : {}),
        message:
          "Request received. Restaurant staff must confirm availability.",
      });
  };
  app.post("/api/reservations", limiter, submit("reservation"));
  app.post("/api/orders", limiter, submit("order"));
  app.use(
    "/api/admin",
    rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: 100,
      standardHeaders: "draft-8",
      legacyHeaders: false,
      message: { error: "Too many staff requests. Try again later." },
    }),
    (req, res, next) => {
      const token = req.get("Authorization")?.replace(/^Bearer /, "") || "";
      if (!timingSafeEqual(digest(token), digest(adminKey)))
        return res.status(401).json({ error: "Staff authorization required." });
      next();
    },
  );
  for (const [path, kind] of [
    ["reservations", "reservation"],
    ["orders", "order"],
  ]) {
    app.get(`/api/admin/${path}`, async (req, res) => {
      const limit = Number(req.query.limit ?? 50),
        offset = Number(req.query.offset ?? 0);
      if (
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 100 ||
        !Number.isSafeInteger(offset) ||
        offset < 0
      )
        return res
          .status(400)
          .json({ error: "Use limit 1–100 and a nonnegative offset." });
      res.json({ items: await repo.list(kind, limit, offset), limit, offset });
    });
  }
  app.patch("/api/admin/requests/:id", async (req, res) => {
    const id = requestIdSchema.safeParse(req.params.id),
      data = statusSchema.safeParse(req.body);
    if (!id.success || !data.success)
      return res
        .status(400)
        .json({
          error:
            "Provide a valid request ID and status: confirmed, completed or cancelled.",
        });
    const row = await repo.update(id.data, data.data.status);
    if (!row) return res.status(404).json({ error: "Request not found." });
    res.json(row);
  });
  app.use("/api", (_req, res) =>
    res.status(404).json({ error: "API endpoint not found." }),
  );
  app.use(
    express.static(fileURLToPath(new URL("../dist/", import.meta.url)), {
      dotfiles: "deny",
    }),
  );
  app.use((err, _req, res, _next) => {
    if (err.type === "entity.parse.failed")
      return res.status(400).json({ error: "Invalid JSON." });
    if (err.type === "entity.too.large")
      return res.status(413).json({ error: "Request is too large." });
    console.error("Request failed:", err.code || err.name); // No customer data or credentials in logs.
    res
      .status(503)
      .json({
        error:
          "We could not save your request. Please retry; duplicate requests are prevented.",
      });
  });
  return app;
}
