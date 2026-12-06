import { z } from 'zod';
import { DIRECTIONS } from '../../../domain/constants.js';

const manualGreenSchema = z.object({
  type: z.literal('MANUAL_GREEN_REQUEST'),
  direction: z.enum(DIRECTIONS),
  duration_sec: z.number().positive('duration_sec must be > 0').max(300, 'duration_sec max is 300').optional(),
  operator_id: z.string().trim().min(1, 'operator_id is required').max(128),
  command_id: z.string().trim().min(1).max(128).optional(),
});

const returnToAutoSchema = z.object({
  type: z.literal('RETURN_TO_AUTOMATIC'),
  operator_id: z.string().trim().min(1, 'operator_id is required').max(128),
  command_id: z.string().trim().min(1).max(128).optional(),
});

export const junctionCommandSchema = z.discriminatedUnion('type', [
  manualGreenSchema,
  returnToAutoSchema,
]);

/**
 * Parse and validate an operator command payload.
 * @param {unknown} payload
 */
export function parseJunctionCommand(payload) {
  return junctionCommandSchema.safeParse(payload);
}
