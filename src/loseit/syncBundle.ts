import type { DailyRecord, FoodLogItem, FoodNutrition } from "./extractors.js";
import { dayNumberToDate } from "./gwt.js";

type Value = bigint | number | Buffer;
type Message = Map<number, Value[]>;

function decode(buffer: Buffer): Message {
  const fields: Message = new Map();
  let offset = 0;
  function varint(): bigint {
    let value = 0n;
    for (let shift = 0n; shift < 64n; shift += 7n) {
      const byte = buffer[offset++];
      if (byte === undefined || (shift === 63n && byte > 1)) break;
      value |= BigInt(byte & 127) << shift;
      if (byte < 128) return value;
    }
    throw new Error("Invalid Lose It sync varint");
  }
  while (offset < buffer.length) {
    const tag = Number(varint());
    const field = Math.floor(tag / 8);
    if (field < 1 || field > 0x1fff_ffff) throw new Error("Invalid Lose It sync field");
    let value: Value;
    switch (tag % 8) {
      case 0: value = varint(); break;
      case 1: value = buffer.readDoubleLE(offset); offset += 8; break;
      case 2: {
        const length = Number(varint());
        if (length > buffer.length - offset) throw new Error("Truncated Lose It sync field");
        value = buffer.subarray(offset, offset + length);
        offset += length;
        break;
      }
      case 5: value = buffer.readFloatLE(offset); offset += 4; break;
      default: throw new Error("Unsupported Lose It sync wire type");
    }
    const values = fields.get(field);
    if (values) values.push(value);
    else fields.set(field, [value]);
  }
  return fields;
}

function encodeVarint(value: bigint): number[] {
  const bytes: number[] = [];
  while (value > 127n) {
    bytes.push(Number(value & 127n) | 128);
    value >>= 7n;
  }
  return [...bytes, Number(value)];
}

export function encodePull(since: number, userId: string): Buffer {
  return Buffer.from([16, ...encodeVarint(BigInt(since)), 32, ...encodeVarint(BigInt(userId))]);
}

function first(message: Message, field: number): Value | undefined {
  return message.get(field)?.[0];
}

function number(message: Message, field: number): number | null {
  const value = first(message, field);
  if (typeof value === "bigint") {
    const decoded = Number(BigInt.asIntN(64, value));
    return Number.isSafeInteger(decoded) ? decoded : null;
  }
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function bytes(message: Message, field: number): Buffer | undefined {
  const value = first(message, field);
  return Buffer.isBuffer(value) ? value : undefined;
}

function sub(message: Message, field: number): Message {
  const value = bytes(message, field);
  return value ? decode(value) : new Map();
}

function text(message: Message, field: number): string | null {
  return bytes(message, field)?.toString("utf8").trim() || null;
}

type Totals = Pick<SyncDay, "caloriesBudget" | "caloriesEaten" | "exerciseCalories">;
export type SyncDay = Omit<DailyRecord, "caloriesBudget" | "caloriesRemaining"> & {
  caloriesBudget: number | null;
  caloriesRemaining: number | null;
};
export type RecordData =
  | { kind: "food"; day: number; order: number; item: FoodLogItem }
  | { kind: "day"; day: number; totals: Totals }
  | { kind: "weight"; day: number; weight: number };

const meals = ["breakfast", "lunch", "dinner", "snacks"] as const;

function food(raw: Message, entry: Message, id: Buffer): FoodLogItem {
  const definition = sub(raw, 3);
  const serving = sub(raw, 4);
  const amount = sub(serving, 1);
  const unit = sub(amount, 4);
  const servingAmount = number(amount, 3);
  const nutrients = new Map<string, number | null>();
  for (const data of sub(serving, 2).get(13) ?? []) {
    if (!Buffer.isBuffer(data)) throw new Error("Invalid Lose It sync nutrient");
    const nutrient = decode(data);
    const name = text(nutrient, 1);
    if (name) nutrients.set(name, number(nutrient, 2));
  }
  const get = (key: string) => nutrients.get(key) ?? null;
  return {
    name: text(definition, 2) ?? "Unnamed food",
    brand: text(definition, 5) ?? "",
    foodId: null,
    entryId: id.toString("base64url"),
    meal: meals[number(entry, 3) ?? -1] ?? null,
    servingAmount,
    servingUnit: (servingAmount !== null && servingAmount > 1 ? text(unit, 3) : null) ?? text(unit, 2),
    quantity: null,
    nutrition: {
      calories: get("energy"), protein: get("protein"), fat: get("fat"),
      saturatedFat: get("saturated_fat"), cholesterol: get("cholesterol"),
      sodium: get("sodium"), carbohydrates: get("carbohydrate"),
      fiber: get("fiber"), sugars: get("sugar"),
    },
  };
}

// Sync records are keyed by entry ID, not date, so moves and deletions replace the old record.
export function mergeBundle(records: ReadonlyMap<string, RecordData>, bundle: Buffer) {
  const updated = new Map(records);
  const envelope = decode(bundle);
  for (const transactions of envelope.get(3) ?? []) {
    if (!Buffer.isBuffer(transactions)) throw new Error("Invalid Lose It sync transaction list");
    const list = decode(transactions);
    for (const kind of [6, 7, 12]) {
      for (const data of list.get(kind) ?? []) {
        if (!Buffer.isBuffer(data)) throw new Error("Invalid Lose It sync record");
        const raw = decode(data);
        if (kind === 7) {
          const entry = sub(raw, 2);
          const id = bytes(entry, 5);
          if (!id?.length) throw new Error("Lose It sync food record is missing its ID");
          const key = `food:${id.toString("hex")}`;
          if (number(entry, 6)) {
            updated.delete(key);
          } else {
            const day = number(entry, 2);
            if (day === null) throw new Error("Lose It sync food record is missing its date");
            updated.set(key, { kind: "food", day, order: number(entry, 4) ?? 0, item: food(raw, entry, id) });
          }
        } else {
          const day = number(raw, 1);
          if (day === null) throw new Error("Lose It sync record is missing its date");
          if (kind === 6) {
            const key = `weight:${day}`;
            const weight = number(raw, 2);
            if (number(raw, 5)) updated.delete(key);
            else if (weight !== null) updated.set(key, { kind: "weight", day, weight });
            else throw new Error("Lose It sync weight record is missing its value");
          } else {
            updated.set(`day:${day}`, {
              kind: "day", day, totals: {
                caloriesBudget: number(sub(raw, 2), 1),
                caloriesEaten: number(raw, 3) ?? 0,
                exerciseCalories: number(raw, 4) ?? 0,
              },
            });
          }
        }
      }
    }
  }
  return updated;
}

export function dailyRecords(records: ReadonlyMap<string, RecordData>, start: number, end: number): SyncDay[] {
  const byDay = new Map<number, RecordData[]>();
  for (const record of records.values()) {
    if (record.day < start || record.day > end) continue;
    const day = byDay.get(record.day);
    if (day) day.push(record);
    else byDay.set(record.day, [record]);
  }
  return [...byDay].sort(([a], [b]) => a - b).map(([dayNumber, records]) => {
    const entries = records.filter(r => r.kind === "food").sort((a, b) =>
      meals.indexOf(a.item.meal ?? "snacks") - meals.indexOf(b.item.meal ?? "snacks") || a.order - b.order,
    ).map(r => r.item);
    const nutrition = {
      calories: 0, protein: 0, fat: 0, saturatedFat: 0, cholesterol: 0,
      sodium: 0, carbohydrates: 0, fiber: 0, sugars: 0,
    };
    for (const entry of entries) {
      for (const key of Object.keys(nutrition) as (keyof FoodNutrition)[]) {
        nutrition[key] += entry.nutrition[key] ?? 0;
      }
    }
    const totals = records.find(r => r.kind === "day")?.totals;
    const caloriesEaten = totals?.caloriesEaten ?? nutrition.calories;
    const exerciseCalories = totals?.exerciseCalories ?? 0;
    const caloriesBudget = totals?.caloriesBudget ?? null;
    return {
      date: dayNumberToDate(dayNumber).toISOString().slice(0, 10),
      dayNumber, caloriesBudget, caloriesEaten, exerciseCalories,
      caloriesRemaining: caloriesBudget === null ? null : caloriesBudget + exerciseCalories - caloriesEaten,
      weight: records.find(r => r.kind === "weight")?.weight ?? null,
      foodEntryCount: entries.length, logged: entries.length > 0, nutrition, entries,
    };
  });
}
