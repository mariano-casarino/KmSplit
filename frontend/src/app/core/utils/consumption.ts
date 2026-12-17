/**
 * Modelo predictivo del gasto del período abierto.
 *
 * Mientras el período no cerró (todavía no se cargó combustible), la app no
 * tiene una liquidación real. Para que el usuario no vea el gasto recién
 * cuando carga, acá se estima cuánto le toca a cada integrante con los km
 * recorridos desde la última carga y el consumo histórico del vehículo.
 *
 * Base del cálculo:
 *  - Consumo: km/l promedio histórico, ponderado por km de cada liquidación
 *    cerrada (no un promedio simple de cocientes, que sobrepondera los
 *    períodos cortos).
 *  - Precio: $/l de la última carga con litros (el precio actual pesa más que
 *    el promedio histórico para saber "cuánto va a gastar").
 *  - Km en común: los km del período que nadie registró, repartidos igual que
 *    en la liquidación real (a todos los activos o solo a los que manejaron,
 *    según `split_unassigned_km_all_members`; si no manejó ninguno, a todos).
 *
 * Si ninguna carga tiene litros cargados, se cae a $/km histórico, así la
 * estimación sigue funcionando aunque falte ese dato.
 */

export interface FuelEstimateTrip {
  userId: number;
  startKm: number;
  endKm: number;
}

export interface FuelEstimateLoad {
  id: number;
  odometerKm: number;
  amount: number | string;
  liters: number | string | null;
}

export interface FuelEstimateSettlement {
  fuelLoadId: number;
  periodStartKm: number;
  periodEndKm: number;
  totalAmount: number | string;
}

export interface FuelEstimateInput {
  /** Último checkpoint: odómetro de la última carga (inicio del período). */
  currentKm: number;
  splitUnassignedAllMembers: boolean;
  activeUserIds: readonly number[];
  trips: readonly FuelEstimateTrip[];
  fuelLoads: readonly FuelEstimateLoad[];
  settlements: readonly FuelEstimateSettlement[];
}

export interface MemberFuelEstimate {
  userId: number;
  /** Km propios registrados en el período abierto. */
  km: number;
  /** Parte que le toca de los km sin registrar (km en común). */
  sharedKm: number;
  /** Gasto estimado en pesos para lo que va del período. */
  estimatedCost: number;
}

export interface OpenPeriodFuelEstimate {
  /** Km desde donde arranca el período abierto (última carga). */
  periodStartKm: number;
  /** Km estimados recorridos en el período (incluye los no registrados). */
  periodKm: number;
  registeredKm: number;
  unassignedKm: number;
  /** null si ninguna liquidación cerrada tiene litros. */
  kmPerLiter: number | null;
  /** null si ninguna carga tiene litros. */
  pricePerLiter: number | null;
  /** $/km histórico, usado cuando no hay litros cargados. */
  costPerKm: number | null;
  /** false si no hay ningún dato histórico para estimar. */
  hasModel: boolean;
  /** Cantidad de liquidaciones cerradas con litros usadas para el consumo. */
  samplePeriods: number;
  members: MemberFuelEstimate[];
  /** Gasto total estimado del período (todos los integrantes). */
  totalCost: number;
}

const num = (value: number | string | null | undefined): number => {
  const parsed = typeof value === 'string' ? parseFloat(value) : value;
  return parsed == null || Number.isNaN(parsed) ? 0 : parsed;
};

export function estimateOpenPeriod(input: FuelEstimateInput): OpenPeriodFuelEstimate {
  const { currentKm, splitUnassignedAllMembers, activeUserIds } = input;

  const loadsById = new Map<number, FuelEstimateLoad>();
  for (const load of input.fuelLoads) loadsById.set(load.id, load);

  // --- Consumo histórico (km/l) y $/km de los períodos cerrados ---

  let kmWithLiters = 0;
  let litersTotal = 0;
  let amountWithLiters = 0;
  let samplePeriods = 0;

  let kmAll = 0;
  let amountAll = 0;

  for (const settlement of input.settlements) {
    const km = Math.max(0, settlement.periodEndKm - settlement.periodStartKm);
    if (km <= 0) continue;

    amountAll += num(settlement.totalAmount);
    kmAll += km;

    const liters = num(loadsById.get(settlement.fuelLoadId)?.liters);
    if (liters <= 0) continue;

    kmWithLiters += km;
    litersTotal += liters;
    amountWithLiters += num(settlement.totalAmount);
    samplePeriods += 1;
  }

  // Promedio ponderado por km: total km / total litros.
  const kmPerLiter = litersTotal > 0 ? kmWithLiters / litersTotal : null;

  // El precio "de hoy" es el de la última carga con litros; si no hay,
  // promedio histórico.
  let pricePerLiter: number | null = null;
  const loadsWithLiters = input.fuelLoads
    .filter((load) => num(load.liters) > 0)
    .sort((a, b) => b.odometerKm - a.odometerKm);
  if (loadsWithLiters.length > 0) {
    const latest = loadsWithLiters[0];
    pricePerLiter = num(latest.amount) / num(latest.liters);
  } else if (litersTotal > 0) {
    pricePerLiter = amountWithLiters / litersTotal;
  }

  const costPerKm = kmAll > 0 ? amountAll / kmAll : null;

  // --- Período abierto: desde la última carga hasta el km más lejano ---

  // Sin checkpoint (vehículo recién creado, sin cargas) no hay período.
  if (currentKm <= 0) {
    return {
      periodStartKm: currentKm,
      periodKm: 0,
      registeredKm: 0,
      unassignedKm: 0,
      kmPerLiter,
      pricePerLiter,
      costPerKm,
      hasModel: kmPerLiter !== null || costPerKm !== null,
      samplePeriods,
      members: [],
      totalCost: 0,
    };
  }

  const registeredByUser = new Map<number, number>();
  let maxKm = currentKm;

  for (const trip of input.trips) {
    if (trip.endKm <= currentKm) continue;

    // Igual que el backend: solo cuenta la parte del viaje que cae dentro
    // del período, aunque haya arrancado antes de la carga.
    const clipped = trip.endKm - Math.max(trip.startKm, currentKm);
    if (clipped <= 0) continue;

    registeredByUser.set(trip.userId, (registeredByUser.get(trip.userId) ?? 0) + clipped);
    maxKm = Math.max(maxKm, trip.endKm);
  }

  const periodKm = maxKm - currentKm;
  const registeredKm = Array.from(registeredByUser.values()).reduce((sum, km) => sum + km, 0);
  const unassignedKm = Math.max(periodKm - registeredKm, 0);

  // Quiénes comparten los km sin registrar: todos los activos o solo los
  // activos que manejaron, con la misma regla que `recalculate_settlement` en
  // el backend. Quien ya no está en el grupo paga sus km, pero no entra en el
  // reparto.
  // Si no manejó ningún integrante, van en partes iguales entre todos (M-09).
  const activeIds = new Set(activeUserIds);
  let splitUserIds = splitUnassignedAllMembers
    ? activeIds
    : new Set([...registeredByUser.keys()].filter((userId) => activeIds.has(userId)));
  if (splitUserIds.size === 0) splitUserIds = activeIds;
  const shareCount = splitUserIds.size || 1;

  const perKmCost =
    kmPerLiter !== null && pricePerLiter !== null
      ? pricePerLiter / kmPerLiter
      : (costPerKm ?? 0);

  const members: MemberFuelEstimate[] = activeUserIds.map((userId) => {
    const km = registeredByUser.get(userId) ?? 0;
    const sharedKm = splitUserIds.has(userId) ? unassignedKm / shareCount : 0;
    return {
      userId,
      km,
      sharedKm,
      estimatedCost: (km + sharedKm) * perKmCost,
    };
  });

  return {
    periodStartKm: currentKm,
    periodKm,
    registeredKm,
    unassignedKm,
    kmPerLiter,
    pricePerLiter,
    costPerKm,
    hasModel: kmPerLiter !== null || costPerKm !== null,
    samplePeriods,
    members,
    totalCost: periodKm * perKmCost,
  };
}
