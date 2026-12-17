import { describe, expect, it } from 'vitest';

import { estimateOpenPeriod, type FuelEstimateInput } from './consumption';

const BASE: FuelEstimateInput = {
  currentKm: 1000,
  splitUnassignedAllMembers: false,
  activeUserIds: [1, 2],
  trips: [],
  fuelLoads: [],
  settlements: [],
};

/** Un período cerrado 0→1000 con 100 litros a $1.000 el litro: 10 km/l. */
function historic(): Pick<FuelEstimateInput, 'fuelLoads' | 'settlements'> {
  return {
    fuelLoads: [{ id: 10, odometerKm: 1000, amount: 100_000, liters: 100 }],
    settlements: [
      {
        fuelLoadId: 10,
        periodStartKm: 0,
        periodEndKm: 1000,
        totalAmount: 100_000,
      },
    ],
  };
}

describe('estimateOpenPeriod', () => {
  it('reparte el gasto según los km de cada integrante desde la última carga', () => {
    const estimate = estimateOpenPeriod({
      ...BASE,
      ...historic(),
      trips: [
        { userId: 1, startKm: 900, endKm: 1050 }, // cruza la carga: cuentan 50
        { userId: 2, startKm: 1050, endKm: 1120 }, // 70
      ],
    });

    expect(estimate.periodKm).toBe(120);
    expect(estimate.registeredKm).toBe(120);
    expect(estimate.unassignedKm).toBe(0);
    expect(estimate.kmPerLiter).toBe(10);
    expect(estimate.pricePerLiter).toBe(1000);
    expect(estimate.members).toEqual([
      { userId: 1, km: 50, sharedKm: 0, estimatedCost: 5_000 },
      { userId: 2, km: 70, sharedKm: 0, estimatedCost: 7_000 },
    ]);
    expect(estimate.totalCost).toBe(12_000);
  });

  it('reparte los km en común entre todos los activos si el vehículo lo pide', () => {
    const estimate = estimateOpenPeriod({
      ...BASE,
      ...historic(),
      splitUnassignedAllMembers: true,
      // 100 km recorridos con un hueco de 50 en el medio.
      trips: [
        { userId: 1, startKm: 1000, endKm: 1025 },
        { userId: 1, startKm: 1075, endKm: 1100 },
      ],
    });

    // 100 km recorridos, 50 registrados: 50 en común → 25 para cada uno.
    expect(estimate.unassignedKm).toBe(50);
    expect(estimate.members).toEqual([
      { userId: 1, km: 50, sharedKm: 25, estimatedCost: 7_500 },
      { userId: 2, km: 0, sharedKm: 25, estimatedCost: 2_500 },
    ]);
    expect(estimate.totalCost).toBe(10_000);
  });

  it('reparte los km en común solo entre quienes manejaron si el vehículo lo pide', () => {
    const estimate = estimateOpenPeriod({
      ...BASE,
      ...historic(),
      // 100 km recorridos con un hueco de 50 en el medio.
      trips: [
        { userId: 1, startKm: 1000, endKm: 1025 },
        { userId: 1, startKm: 1075, endKm: 1100 },
      ],
    });

    expect(estimate.unassignedKm).toBe(50);
    expect(estimate.members).toEqual([
      { userId: 1, km: 50, sharedKm: 50, estimatedCost: 10_000 },
      { userId: 2, km: 0, sharedKm: 0, estimatedCost: 0 },
    ]);
  });

  it('quien ya no está en el grupo no entra en el reparto de los km en común', () => {
    // Igual que la liquidación (M-05): el 3 manejó antes de irse, paga sus km
    // y los 5 km sin registrar quedan solo para el 1, que sí manejó.
    const estimate = estimateOpenPeriod({
      ...BASE,
      ...historic(),
      trips: [
        { userId: 3, startKm: 1000, endKm: 1030 },
        { userId: 1, startKm: 1030, endKm: 1090 },
        { userId: 1, startKm: 1095, endKm: 1100 },
      ],
    });

    expect(estimate.unassignedKm).toBe(5);
    expect(estimate.members).toEqual([
      { userId: 1, km: 65, sharedKm: 5, estimatedCost: 7_000 },
      { userId: 2, km: 0, sharedKm: 0, estimatedCost: 0 },
    ]);
  });

  it('si no manejó ningún integrante, los km en común van en partes iguales', () => {
    // M-09: con "solo quienes manejaron" y sin integrantes que hayan manejado,
    // la liquidación reparte los km sin registrar entre todos.
    const estimate = estimateOpenPeriod({
      ...BASE,
      ...historic(),
      trips: [
        { userId: 3, startKm: 1000, endKm: 1030 },
        { userId: 3, startKm: 1070, endKm: 1100 },
      ],
    });

    expect(estimate.unassignedKm).toBe(40);
    expect(estimate.members).toEqual([
      { userId: 1, km: 0, sharedKm: 20, estimatedCost: 2_000 },
      { userId: 2, km: 0, sharedKm: 20, estimatedCost: 2_000 },
    ]);
  });

  it('usa el precio de la última carga con litros para estimar el gasto de hoy', () => {
    const estimate = estimateOpenPeriod({
      ...BASE,
      fuelLoads: [
        { id: 10, odometerKm: 500, amount: 40_000, liters: 100 }, // $400/l
        { id: 11, odometerKm: 1000, amount: 90_000, liters: 100 }, // $900/l, última
      ],
      settlements: [
        { fuelLoadId: 10, periodStartKm: 0, periodEndKm: 500, totalAmount: 40_000 },
        { fuelLoadId: 11, periodStartKm: 500, periodEndKm: 1000, totalAmount: 90_000 },
      ],
      trips: [{ userId: 1, startKm: 1000, endKm: 1050 }],
    });

    // Consumo ponderado: 500 + 500 km con 200 l → 5 km/l.
    expect(estimate.kmPerLiter).toBe(5);
    // Precio: el de la última carga, no el promedio histórico ($650).
    expect(estimate.pricePerLiter).toBe(900);
    expect(estimate.members[0].estimatedCost).toBe(9_000);
  });

  it('cae a $/km histórico cuando ninguna carga tiene litros', () => {
    const estimate = estimateOpenPeriod({
      ...BASE,
      fuelLoads: [{ id: 10, odometerKm: 1000, amount: 120_000, liters: null }],
      settlements: [
        { fuelLoadId: 10, periodStartKm: 0, periodEndKm: 1000, totalAmount: 120_000 },
      ],
      trips: [{ userId: 1, startKm: 1000, endKm: 1050 }],
    });

    expect(estimate.kmPerLiter).toBeNull();
    expect(estimate.pricePerLiter).toBeNull();
    expect(estimate.costPerKm).toBe(120);
    expect(estimate.hasModel).toBe(true);
    expect(estimate.samplePeriods).toBe(0);
    expect(estimate.members[0].estimatedCost).toBe(6_000);
  });

  it('no estima nada si todavía no hay historial de cargas', () => {
    const estimate = estimateOpenPeriod({
      ...BASE,
      trips: [{ userId: 1, startKm: 1000, endKm: 1050 }],
    });

    expect(estimate.hasModel).toBe(false);
    expect(estimate.totalCost).toBe(0);
    expect(estimate.members.every((member) => member.estimatedCost === 0)).toBe(true);
  });

  it('sin checkpoint (vehículo sin cargas) no inventa un período', () => {
    const estimate = estimateOpenPeriod({
      ...BASE,
      ...historic(),
      currentKm: 0,
      trips: [{ userId: 1, startKm: 0, endKm: 500 }],
    });

    expect(estimate.periodKm).toBe(0);
    expect(estimate.members).toEqual([]);
    expect(estimate.totalCost).toBe(0);
  });
});
