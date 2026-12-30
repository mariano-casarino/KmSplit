/**
 * Fechas de calendario ("YYYY-MM-DD"), siempre en la hora local del usuario.
 *
 * Hay dos trampas que se evitan usando estas funciones:
 * - `new Date('2026-07-10')` se lee como medianoche UTC: en Argentina todavía
 *   es el 9 y se muestra un día antes.
 * - `toISOString()` devuelve la fecha en UTC: en Argentina, después de las
 *   21:00 ya es la de mañana.
 *
 * Los valores con hora (`created_at`, `joined_at`) no tienen este problema:
 * traen su zona, y `new Date()` los lee bien.
 */

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Lee una fecha de la API. "YYYY-MM-DD" es ese día a las 00:00 locales. */
export function parseDate(value: string): Date {
  const match = DATE_ONLY.exec(value);
  if (!match) return new Date(value);
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

/** Fecha local en formato "YYYY-MM-DD", como la espera la API. */
export function toIsoDate(date: Date): string {
  return `${date.getFullYear()}-${twoDigits(date.getMonth() + 1)}-${twoDigits(date.getDate())}`;
}

/** La fecha de hoy ("YYYY-MM-DD"). */
export function todayIso(): string {
  return toIsoDate(new Date());
}

/**
 * Fecha ("YYYY-MM-DD") de hace `days` días, para cortar listas por fecha. La
 * usan el resumen y el historial, así muestran exactamente los mismos registros.
 */
export function isoDaysAgo(days: number, now: Date = new Date()): string {
  const date = new Date(now);
  date.setDate(date.getDate() - days);
  return toIsoDate(date);
}

/** "2026-07-10" -> "10/07/2026". Si no es una fecha, la devuelve tal cual. */
export function formatDate(value: string): string {
  const date = parseDate(value);
  if (Number.isNaN(date.getTime())) return value;
  return `${twoDigits(date.getDate())}/${twoDigits(date.getMonth() + 1)}/${date.getFullYear()}`;
}

/** "2026-07-10" -> "10/07". Si no es una fecha, la devuelve tal cual. */
export function formatShortDate(value: string): string {
  const date = parseDate(value);
  if (Number.isNaN(date.getTime())) return value;
  return `${twoDigits(date.getDate())}/${twoDigits(date.getMonth() + 1)}`;
}

function twoDigits(value: number): string {
  return String(value).padStart(2, '0');
}
