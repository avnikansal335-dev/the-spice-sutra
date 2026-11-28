import pg from "pg";
export function createPool(connectionString = process.env.DATABASE_URL) {
  if (!connectionString)
    throw new Error("DATABASE_URL is required. See .env.example.");
  return new pg.Pool({
    connectionString,
    max: 5,
    connectionTimeoutMillis: 5000,
    statement_timeout: 10000,
  });
}
export async function migrate(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS requests (
    id UUID PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('reservation', 'order')),
    payload_hash TEXT NOT NULL,
    details JSONB NOT NULL,
    total_rupees INTEGER,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','confirmed','completed','cancelled')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  ); CREATE INDEX IF NOT EXISTS requests_kind_created_idx ON requests(kind, created_at DESC);`);
}
export function repository(pool) {
  return {
    health: () => pool.query("SELECT 1"),
    async create({ id, kind, hash, details, total }) {
      const result = await pool.query(
        `INSERT INTO requests (id, kind, payload_hash, details, total_rupees)
        VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING RETURNING *`,
        [id, kind, hash, details, total ?? null],
      );
      if (result.rows[0]) return { row: result.rows[0], created: true };
      const previous = await pool.query("SELECT * FROM requests WHERE id=$1", [
        id,
      ]);
      return { row: previous.rows[0], created: false };
    },
    async list(kind, limit, offset) {
      const result = await pool.query(
        "SELECT id,kind,details,total_rupees,status,created_at,updated_at FROM requests WHERE kind=$1 ORDER BY created_at DESC,id LIMIT $2 OFFSET $3",
        [kind, limit, offset],
      );
      return result.rows;
    },
    async update(id, status) {
      const result = await pool.query(
        "UPDATE requests SET status=$2,updated_at=NOW() WHERE id=$1 RETURNING id,kind,status,updated_at",
        [id, status],
      );
      return result.rows[0];
    },
  };
}
