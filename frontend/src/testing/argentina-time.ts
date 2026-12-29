import { vi } from 'vitest';

/**
 * Fija la zona horaria de Argentina y la hora, para los tests de fechas. La CI
 * corre en UTC: sin fijar la zona, un error que solo se ve en Argentina pasa de
 * largo.
 *
 * @param localTime hora de Argentina, por ejemplo '2026-12-29T22:30'
 */
export function useArgentinaTime(localTime: string): void {
  vi.stubEnv('TZ', 'America/Argentina/Cordoba');
  // Se simula solo Date, no los timers.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${localTime}:00-03:00`));

  // Si el entorno ignora TZ, que el test falle en vez de pasar sin probar nada.
  if (new Date().getHours() !== Number(localTime.slice(11, 13))) {
    throw new Error('No se pudo fijar la zona horaria de Argentina.');
  }
}

export function restoreTime(): void {
  vi.useRealTimers();
  vi.unstubAllEnvs();
}
