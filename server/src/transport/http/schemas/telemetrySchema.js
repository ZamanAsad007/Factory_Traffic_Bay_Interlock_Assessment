import { z } from 'zod';
import { DIRECTIONS, VEHICLE_TYPES } from '../../../domain/constants.js';

export const telemetryEventSchema = z.object({
  event_id: z.string().trim().min(1, 'event_id is required').max(128),
  event_type: z.enum(['VEHICLE_ARRIVED', 'VEHICLE_CLEARED']),
  junction_id: z.string().trim().min(1, 'junction_id is required').max(64),
  direction: z.enum(DIRECTIONS),
  vehicle_id: z.string().trim().min(1, 'vehicle_id is required').max(128),
  vehicle_type: z.enum(VEHICLE_TYPES),
  sequence_no: z.number().int('sequence_no must be an integer').nonnegative('sequence_no must be >= 0'),
  timestamp: z
    .string()
    .trim()
    .min(1, 'timestamp is required')
    .refine((val) => !Number.isNaN(Date.parse(val)), {
      message: 'timestamp must be a valid ISO-8601 date string',
    }),
});

/**
 * Parse and validate a telemetry payload with zod.
 * @param {unknown} payload
 */
export function parseTelemetryEvent(payload) {
  return telemetryEventSchema.safeParse(payload);
}
