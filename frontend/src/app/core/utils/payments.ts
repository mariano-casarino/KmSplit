import { SettlementDetail } from '../models/settlement.model';
import { formatMoney } from './format-args';

type Payment = Pick<SettlementDetail, 'amount_owed' | 'paid' | 'paid_amount'>;

/**
 * Lo que queda por saldar de una parte: positivo si todavía debe, negativo si
 * hay que devolverle, cero si está saldada.
 *
 * Si pagó y un recálculo le cambió la parte en más de $0,05, el back la deja
 * sin pagar y guarda cuánto pagó (`paid_amount`): lo pendiente es la diferencia.
 */
export function pendingAmount(detail: Payment): number {
  if (detail.paid) return 0;
  const owed = Number(detail.amount_owed) || 0;
  if (detail.paid_amount == null) return Math.max(owed, 0);
  return Math.round((owed - Number(detail.paid_amount)) * 100) / 100;
}

/** "Pagó $5.500 · faltan $1.000" o "Pagó $5.500 · hay que devolverle $1.500",
 *  o null si no hay un pago parcial que mostrar. */
export function paymentNote(detail: Payment): string | null {
  if (detail.paid || detail.paid_amount == null) return null;
  const pending = pendingAmount(detail);
  if (pending === 0) return null;
  const paid = `Pagó $${formatMoney(detail.paid_amount)}`;
  return pending > 0
    ? `${paid} · faltan $${formatMoney(pending)}`
    : `${paid} · hay que devolverle $${formatMoney(-pending)}`;
}

/** Si quien cargó puede tildar o destildar la parte: las que tienen algo que
 *  pagar, y las de $0 con plata para devolver. */
export function canTogglePaid(
  detail: Payment & Pick<SettlementDetail, 'unassigned_km_share'>,
): boolean {
  return (
    Number(detail.amount_owed) > 0 ||
    Number(detail.unassigned_km_share) > 0 ||
    pendingAmount(detail) !== 0
  );
}
