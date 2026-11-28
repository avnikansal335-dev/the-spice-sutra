import { createPool, migrate, repository } from "./db.js";
import { createApp } from "./app.js";
const pool = createPool();
pool.on("error", (error) =>
  console.error("Database connection error:", error.code || error.name),
);
try {
  const app = createApp({
    repo: repository(pool),
    adminKey: process.env.ADMIN_API_KEY,
    production: process.env.NODE_ENV === "production",
  });
  await migrate(pool);
  const server = app.listen(Number(process.env.PORT) || 3000, "0.0.0.0", () =>
    console.log(
      `The Spice Sutra is listening on port ${Number(process.env.PORT) || 3000}`,
    ),
  );
  const shutdown = () => {
    server.close(async () => {
      await pool.end();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
} catch (error) {
  console.error("Startup failed:", error.code || error.message);
  await pool.end();
  process.exitCode = 1;
}
