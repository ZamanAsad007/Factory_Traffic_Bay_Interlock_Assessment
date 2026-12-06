import { Router } from 'express';
import { ValidationError } from '../../../application/errors.js';
import {
  controllerAckSchema,
  controllerBehaviorSchema,
} from '../schemas/controllerSchema.js';

/**
 * @param {{ junctionManager: import('../../../application/junctionManager.js').JunctionManager, controller: import('../../../infrastructure/simulatedController.js').SimulatedController }} deps
 */
export function createControllerRouter({ junctionManager, controller }) {
  const router = Router();

  router.post('/controller/ack', (req, res) => {
    const parsed = controllerAckSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ValidationError('Invalid controller ack payload', {
        issues: parsed.error.issues.map((i) => ({
          path: i.path.join('.'),
          message: i.message,
        })),
      });
    }

    const { junction_id: junctionId, ...rest } = parsed.data;
    // Throws 404 if junction does not exist
    junctionManager.getActor(junctionId);

    const outcome = controller.submitReport(junctionId, rest);
    res.status(202).json(outcome);
  });

  router.post('/controller/behavior', (req, res) => {
    const parsed = controllerBehaviorSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ValidationError('Invalid controller behavior payload', {
        issues: parsed.error.issues.map((i) => ({
          path: i.path.join('.'),
          message: i.message,
        })),
      });
    }

    const { junction_id: junctionId, behavior } = parsed.data;
    junctionManager.getActor(junctionId);

    const result = controller.setBehavior(junctionId, behavior);
    res.status(200).json(result);
  });

  return router;
}
