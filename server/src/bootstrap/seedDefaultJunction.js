/**
 * Seed default Junction A on first boot when no junctions exist in persistence.
 * Never hardcode Junction A inside the domain engine or UI.
 *
 * @param {import('../application/junctionManager.js').JunctionManager} junctionManager
 */
export function seedDefaultJunction(junctionManager) {
  if (junctionManager.listSnapshots().length === 0) {
    return junctionManager.createJunction({
      id: 'A',
      name: 'Junction A',
    });
  }
  return null;
}
