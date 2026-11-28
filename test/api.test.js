import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createPool, migrate, repository } from "../server/db.js";
import { createApp } from "../server/app.js";
import {
  reservationSchema,
  orderSchema,
  reservationTimestamp,
} from "../server/validation.js";

const tomorrow = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
const booking = {
  name: "Test Diner",
  phone: "9876543210",
  date: tomorrow,
  time: "7:00 PM",
  guests: 2,
  diet: "Standard",
  requests: "Test booking",
};
const order = {
  name: "Test Diner",
  phone: "9876543210",
  items: [
    { id: 1, quantity: 2 },
    { id: 5, quantity: 1 },
  ],
  notes: "",
};
test("validation rejects invalid dates, contact details and unknown input", () => {
  assert.equal(
    reservationSchema.safeParse({ ...booking, date: "2027-02-30" }).success,
    false,
  );
  assert.equal(
    reservationSchema.safeParse({ ...booking, phone: "123" }).success,
    false,
  );
  assert.equal(
    reservationSchema.safeParse({ ...booking, guests: 100 }).success,
    false,
  );
  assert.equal(orderSchema.safeParse({ ...order, total: 1 }).success, false);
  assert.equal(
    orderSchema.safeParse({ ...order, items: [{ id: 1, quantity: 0 }] })
      .success,
    false,
  );
  assert.equal(
    orderSchema.safeParse({
      ...order,
      items: [
        { id: 1, quantity: 1 },
        { id: 1, quantity: 1 },
      ],
    }).success,
    false,
  );
});
test("reservation time uses India timezone independent of host", () => {
  assert.equal(
    reservationTimestamp({
      ...booking,
      date: "2027-01-01",
      time: "7:00 PM",
    }).toISOString(),
    "2027-01-01T13:30:00.000Z",
  );
});
test(
  "integration with PostgreSQL",
  { skip: !process.env.TEST_DATABASE_URL },
  async (t) => {
    // Use a dedicated disposable database: this suite removes its records afterwards.
    const pool = createPool(process.env.TEST_DATABASE_URL);
    await migrate(pool);
    await migrate(pool);
    const adminKey = "integration-test-secret-at-least-32-characters";
    const app = createApp({ repo: repository(pool), adminKey });
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const ids = [];
    const submit = async (path, body, id = randomUUID(), extra = {}) => {
      ids.push(id);
      const response = await fetch(base + path, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": id,
          ...extra,
        },
        body: JSON.stringify(body),
      });
      return { status: response.status, data: await response.json() };
    };
    try {
      await t.test("health and frontend are served", async () => {
        assert.equal((await fetch(base + "/api/health")).status, 200);
        assert.match(await (await fetch(base)).text(), /The Spice Sutra/);
        assert.equal((await fetch(base + "/.env")).status, 404);
      });
      await t.test(
        "reservation persists and duplicate concurrent requests create one row",
        async () => {
          const id = randomUUID();
          const results = await Promise.all([
            submit("/api/reservations", booking, id),
            submit("/api/reservations", booking, id),
          ]);
          assert.deepEqual(results.map((r) => r.status).sort(), [200, 201]);
          assert.equal(results[0].data.status, "pending");
          assert.equal(
            (
              await pool.query("SELECT count(*) FROM requests WHERE id=$1", [
                id,
              ])
            ).rows[0].count,
            "1",
          );
          const conflict = await submit(
            "/api/reservations",
            { ...booking, guests: 3 },
            id,
          );
          assert.equal(conflict.status, 409);
        },
      );
      await t.test(
        "order prices calculated by server and snapshot saved",
        async () => {
          const result = await submit("/api/orders", order);
          assert.equal(result.status, 201);
          assert.equal(result.data.subtotal, 820);
          const saved = (
            await pool.query("SELECT details FROM requests WHERE id=$1", [
              result.data.id,
            ])
          ).rows[0].details;
          assert.equal(saved.fulfilment, "pickup");
          assert.equal(saved.items[0].unitPrice, 340);
          assert.equal(
            (await submit("/api/orders", { ...order, total: 1 })).status,
            400,
          );
          assert.equal(
            (
              await submit("/api/orders", {
                ...order,
                items: [{ id: 99, quantity: 1 }],
              })
            ).status,
            400,
          );
        },
      );
      await t.test(
        "past dates, invalid slots and cross-site requests rejected",
        async () => {
          assert.equal(
            (
              await submit("/api/reservations", {
                ...booking,
                date: "2020-01-01",
              })
            ).status,
            400,
          );
          assert.equal(
            (await submit("/api/reservations", { ...booking, time: "3:00 AM" }))
              .status,
            400,
          );
          assert.equal(
            (
              await submit("/api/orders", order, randomUUID(), {
                "Sec-Fetch-Site": "cross-site",
              })
            ).status,
            403,
          );
          const r = await fetch(base + "/api/orders", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{",
          });
          assert.equal(r.status, 400);
        },
      );
      await t.test(
        "staff access protected and status changes persisted",
        async () => {
          assert.equal(
            (await fetch(base + "/api/admin/reservations")).status,
            401,
          );
          assert.equal(
            (
              await fetch(base + "/api/admin/orders", {
                headers: { Authorization: "Bearer wrong" },
              })
            ).status,
            401,
          );
          const headers = {
            Authorization: `Bearer ${adminKey}`,
            "Content-Type": "application/json",
          };
          const listed = await (
            await fetch(base + "/api/admin/reservations", { headers })
          ).json();
          assert.ok(listed.items.length);
          const id = listed.items.find((item) => ids.includes(item.id)).id;
          const update = await fetch(base + "/api/admin/requests/" + id, {
            method: "PATCH",
            headers,
            body: JSON.stringify({ status: "confirmed" }),
          });
          assert.equal(update.status, 200);
          assert.equal((await update.json()).status, "confirmed");
          assert.equal(
            (await pool.query("SELECT status FROM requests WHERE id=$1", [id]))
              .rows[0].status,
            "confirmed",
          );
          assert.equal(
            (await fetch(base + "/api/admin/orders?limit=999", { headers }))
              .status,
            400,
          );
        },
      );
      await t.test(
        "stored data survives a new database connection",
        async () => {
          const another = createPool(process.env.TEST_DATABASE_URL);
          try {
            assert.ok(
              (
                await another.query(
                  "SELECT id FROM requests WHERE id=ANY($1::uuid[])",
                  [ids],
                )
              ).rows.length > 0,
            );
          } finally {
            await another.end();
          }
        },
      );
    } finally {
      await pool.query("DELETE FROM requests WHERE id=ANY($1::uuid[])", [ids]);
      await new Promise((resolve) => server.close(resolve));
      await pool.end();
    }
  },
);
test("rate limit and database failure return recoverable JSON", async () => {
  const app = createApp({
    adminKey: "integration-test-secret-at-least-32-characters",
    rateLimitMax: 1,
    repo: {
      health: async () => {
        throw new Error("offline");
      },
    },
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(base + "/api/health")).status, 503);
    const send = () =>
      fetch(base + "/api/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
    assert.equal((await send()).status, 400);
    const blocked = await send();
    assert.equal(blocked.status, 429);
    assert.match((await blocked.json()).error, /Too many/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
