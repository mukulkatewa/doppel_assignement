import { z } from 'zod';
import { IANAZone } from 'luxon';

export const KINDS = ['cook', 'cleaner', 'driver', 'dog_walker', 'rent', 'electricity', 'other'] as const;
export const CHANNELS = ['push', 'whatsapp', 'sms', 'email'] as const;

/** Category is derived from kind, so the client can't send a contradictory pair. */
export const categoryOf = (kind: (typeof KINDS)[number]) =>
  ['cook', 'cleaner', 'driver', 'dog_walker'].includes(kind)
    ? 'salary'
    : kind === 'other'
      ? 'other'
      : 'bill';

const unique = <T>(arr: T[]) => new Set(arr).size === arr.length;

const timezone = z.string().refine((tz) => IANAZone.isValidZone(tz), 'must be a valid IANA timezone, e.g. Asia/Kolkata');

export const createUserSchema = z.strictObject({
  name: z.string().trim().min(1).max(80),
  phone: z.string().regex(/^\+[1-9]\d{7,14}$/, 'must be E.164, e.g. +919876543210'),
  timezone: timezone.default('Asia/Kolkata'),
  remind_hour: z.int().min(0).max(23).default(9),
  channels: z.array(z.enum(CHANNELS)).min(1).max(4).refine(unique, 'channels must be unique').default(['push']),
});

export const updateUserSchema = createUserSchema
  .omit({ phone: true })
  .partial()
  .refine((o) => Object.keys(o).length > 0, 'body must contain at least one field');

const obligationFields = {
  kind: z.enum(KINDS),
  label: z.string().trim().min(1).max(60),
  payee_name: z.string().trim().min(1).max(80).nullable().optional(),
  // Money in minor units (paise). Upper bound guards against fat-finger extra zeros.
  amount_minor: z.int().positive().max(10_000_000_00, 'amount looks too large'),
  currency: z.literal('INR').default('INR'),
  due_day: z.int().min(1).max(31),
  remind_offsets: z
    .array(z.int().min(0).max(7))
    .min(1)
    .max(3)
    .refine(unique, 'remind_offsets must be unique')
    .default([3, 0]),
};

export const createObligationSchema = z.strictObject(obligationFields);

export const updateObligationSchema = z
  .strictObject({ ...obligationFields, active: z.boolean() })
  .partial()
  .refine((o) => Object.keys(o).length > 0, 'body must contain at least one field');

export const cycleParam = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'cycle must be YYYY-MM');

export const markCycleSchema = z.strictObject({
  status: z.enum(['paid', 'skipped']),
  amount_minor: z.int().positive().max(10_000_000_00).optional(),
});

export const idParam = z.strictObject({ id: z.uuid('id must be a UUID') });

export const listQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().max(200).optional(),
});
