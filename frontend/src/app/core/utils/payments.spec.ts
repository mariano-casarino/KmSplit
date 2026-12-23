import { describe, expect, it } from 'vitest';

import { canTogglePaid, paymentNote, pendingAmount } from './payments';

function part(
  amount_owed: number,
  paid: boolean,
  paid_amount: number | null,
  unassigned_km_share = 0,
) {
  return { amount_owed, paid, paid_amount, unassigned_km_share };
}

describe('pagos de una parte: pendiente y diferencia contra lo pagado', () => {
  it('lo pendiente es lo que debe si no pagó nada, y cero si está pagada', () => {
    expect(pendingAmount(part(5500, false, null))).toBe(5500);
    expect(pendingAmount(part(5500, true, 5500))).toBe(0);
    expect(pendingAmount(part(5500.03, true, 5500))).toBe(0);
  });

  it('si pagó otro monto, lo pendiente es la diferencia, para un lado o para el otro', () => {
    expect(pendingAmount(part(6500, false, 5500))).toBe(1000);
    expect(pendingAmount(part(5500.07, false, 5500))).toBe(0.07);
    expect(pendingAmount(part(4000, false, 5500))).toBe(-1500);
  });

  it('arma el texto de lo que falta o de lo que hay que devolver', () => {
    expect(paymentNote(part(6500, false, 5500))).toBe('Pagó $5.500 · faltan $1.000');
    expect(paymentNote(part(5500.07, false, 5500))).toBe('Pagó $5.500 · faltan $0,07');
    expect(paymentNote(part(4000, false, 5500))).toBe('Pagó $5.500 · hay que devolverle $1.500');
  });

  it('sin un pago parcial no hay texto', () => {
    expect(paymentNote(part(5500, false, null))).toBeNull();
    expect(paymentNote(part(5500.03, true, 5500))).toBeNull();
  });

  it('una fila en $0 con plata para devolver se puede tildar', () => {
    expect(canTogglePaid(part(0, false, 3000))).toBe(true);
    expect(canTogglePaid(part(0, false, null))).toBe(false);
    expect(canTogglePaid(part(0, true, 0))).toBe(false);
    expect(canTogglePaid(part(0, false, null, 3.33))).toBe(true);
  });
});
