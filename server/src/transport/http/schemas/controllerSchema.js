import { z } from 'zod';
import { DIRECTIONS } from '../../../domain/constants.js';

const signalEnum = z.enum(['GREEN', 'YELLOW', 'RED']);

export const controllerAckSchema = z.object({
  junction_id: z.string().trim().min(1, 'junction_id is required').max(64),
  result: z.enum(['ACK', 'NACK', 'OFFLINE']),
  delay_ms: z.number().int().nonnegative().max(120000).optional(),
  command_id: z.string().trim().min(1).max(128).optional(),
  reported_signals: z
    .record(z.enum(DIRECTIONS), signalEnum)
    .optional(),
});

export const controllerBehaviorSchema = z.object({
  junction_id: z.string().trim().min(1, 'junction_id is required').max(64),
  behavior: z.enum(['AUTO', 'MANUAL_ACK']),
});
