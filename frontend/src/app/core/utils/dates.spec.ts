import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { restoreTime, useArgentinaTime } from '../../../testing/argentina-time';
import { formatDate, formatShortDate, isoDaysAgo, parseDate, todayIso, toIsoDate } from './dates';

describe('fechas en Argentina, a las 22:30', () => {
  beforeEach(() => {
    // A esta hora en UTC ya es 30/12.
    useArgentinaTime('2026-12-29T22:30');
  });

  afterEach(() => restoreTime());

  it('hoy es el día local, no el de UTC', () => {
    expect(todayIso()).toBe('2026-12-29');
  });

  it('cambia de día a la medianoche local', () => {
    expect(toIsoDate(new Date('2026-12-29T23:59:59-03:00'))).toBe('2026-12-29');
    expect(toIsoDate(new Date('2026-12-30T00:00:00-03:00'))).toBe('2026-12-30');
  });

  it('isoDaysAgo cuenta desde hoy, no desde mañana', () => {
    expect(isoDaysAgo(0)).toBe('2026-12-29');
    expect(isoDaysAgo(7)).toBe('2026-12-22');
  });

  it('una fecha sin hora es ese día a la medianoche local', () => {
    const date = parseDate('2026-07-10');
    expect([date.getFullYear(), date.getMonth(), date.getDate(), date.getHours()]).toEqual([
      2026, 6, 10, 0,
    ]);
  });

  it('un valor con hora conserva su instante', () => {
    const value = '2026-07-10T01:30:00Z';
    expect(parseDate(value).getTime()).toBe(new Date(value).getTime());
  });

  it('muestra el mismo día que guarda la API', () => {
    expect(formatDate('2026-07-10')).toBe('10/07/2026');
    expect(formatDate('2026-01-01')).toBe('01/01/2026');
    expect(formatShortDate('2026-07-10')).toBe('10/07');
    expect(formatShortDate('2026-01-01')).toBe('01/01');
  });

  it('lo que no es una fecha queda como vino', () => {
    expect(formatDate('sin fecha')).toBe('sin fecha');
    expect(formatShortDate('sin fecha')).toBe('sin fecha');
  });
});

describe('isoDaysAgo', () => {
  it('devuelve la fecha de hace N días', () => {
    const now = new Date('2026-03-10T12:00:00Z');
    expect(isoDaysAgo(0, now)).toBe('2026-03-10');
    expect(isoDaysAgo(7, now)).toBe('2026-03-03');
  });

  it('cruza fin de mes y de año', () => {
    expect(isoDaysAgo(7, new Date('2026-03-03T12:00:00Z'))).toBe('2026-02-24');
    expect(isoDaysAgo(7, new Date('2026-01-03T12:00:00Z'))).toBe('2025-12-27');
  });
});
