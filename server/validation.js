import { z } from "zod";
export const slots = [
  "12:00 PM",
  "12:30 PM",
  "1:00 PM",
  "1:30 PM",
  "2:00 PM",
  "2:30 PM",
  "7:00 PM",
  "7:30 PM",
  "8:00 PM",
  "8:30 PM",
  "9:00 PM",
  "9:30 PM",
  "10:00 PM",
];
const customer = {
  name: z.string().trim().min(2).max(80),
  phone: z
    .string()
    .regex(/^[6-9][0-9]{9}$/, "Enter a valid 10-digit Indian mobile number."),
};
export const reservationSchema = z
  .object({
    ...customer,
    date: z.iso.date(),
    time: z.enum(slots),
    guests: z.number().int().min(1).max(8),
    diet: z.enum(["Standard", "Pure Veg", "Jain Friendly", "Gluten Free"]),
    requests: z.string().trim().max(500).default(""),
  })
  .strict();
export const orderSchema = z
  .object({
    ...customer,
    notes: z.string().trim().max(500).default(""),
    items: z
      .array(
        z
          .object({
            id: z.number().int().min(1).max(6),
            quantity: z.number().int().min(1).max(30),
          })
          .strict(),
      )
      .min(1)
      .max(6),
  })
  .strict()
  .refine(
    (v) => new Set(v.items.map((i) => i.id)).size === v.items.length,
    "Each dish must appear only once.",
  );
export function reservationTimestamp({ date, time }) {
  const [clock, period] = time.split(" ");
  const [hours, minutes] = clock.split(":").map(Number);
  return new Date(
    `${date}T${String((hours % 12) + (period === "PM" ? 12 : 0)).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:00+05:30`,
  );
}
export const requestIdSchema = z.uuid();
export const statusSchema = z
  .object({ status: z.enum(["confirmed", "completed", "cancelled"]) })
  .strict();
