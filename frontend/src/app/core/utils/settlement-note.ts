import { Settlement } from '../models/settlement.model';

/**
 * Nota para una liquidación con la regla "solo entre quienes manejaron" en la
 * que no manejó ningún integrante: los km sin registrar se repartieron en
 * partes iguales (M-09). Si no corresponde, null.
 */
export function equalSplitNote(settlement: Settlement): string | null {
  if (!settlement.equal_split) return null;
  const nobodyDrove = settlement.details.every((d) => Number(d.registered_km) === 0);
  return nobodyDrove
    ? 'Nadie registró viajes en este período: se repartió en partes iguales entre todos.'
    : 'Ningún integrante registró viajes en este período: los km sin registrar se repartieron en partes iguales entre los integrantes.';
}
