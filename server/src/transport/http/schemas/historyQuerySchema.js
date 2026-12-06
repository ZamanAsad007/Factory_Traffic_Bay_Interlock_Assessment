import { z } from 'zod';
import { DIRECTIONS, MODES } from '../../../domain/constants.js';

function parseTimestampParam(val) {
  if (val === undefined || val === '') return undefined;
  if (/^\d+$/.test(String(val))) {
    const num = Number(val);
    return Number.isFinite(num) ? num : NaN;
  }
  const parsed = Date.parse(String(val));
  return Number.isNaN(parsed) ? NaN : parsed;
}

export const historyQuerySchema = z.object({
  type: z.string().trim().min(1).max(64).optional(),
  direction: z.enum(DIRECTIONS).optional(),
  mode: z.enum([MODES.AUTOMATIC, MODES.MANUAL, MODES.EMERGENCY, MODES.DEGRADED]).optional(),
  from: z
    .union([z.string(), z.number()])
    .optional()
    .transform((v) => parseTimestampParam(v))
    .refine((v) => v === undefined || Number.isFinite(v), {
      message: 'from must be a valid epoch ms or ISO timestamp',
    }),
  to: z
    .union([z.string(), z.number()])
    .optional()
    .transform((v) => parseTimestampParam(v))
    .refine((v) => v === undefined || Number.isFinite(v), {
      message: 'to must be a valid epoch ms or ISO timestamp',
    }),
  limit: z
    .union([z.string(), z.number()])
    .optional()
    .transform((v) => (v === undefined || v === '' ? undefined : Number(v)))
    .refine((v) => v === undefined || (Number.isInteger(v) && v >= 1 && v <= 500), {
      message: 'limit must be an integer between 1 and 500',
    }),
  cursor: z
    .union([z.string(), z.number()])
    .optional()
    .transform((v) => (v === undefined || v === '' ? undefined : Number(v)))
    .refine((v) => v === undefined || (Number.isInteger(v) && v > 0), {
      message: 'cursor must be a positive integer',
    }),
});
