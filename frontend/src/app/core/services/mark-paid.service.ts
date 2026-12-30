import { HttpErrorResponse } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, Subject, catchError, concat, map, of, takeUntil, tap } from 'rxjs';

import { Settlement, SettlementDetail } from '../models/settlement.model';
import { Dashboard } from '../models/vehicle.model';
import { SettlementService } from './settlement.service';
import { VehicleService } from './vehicle.service';

/** Aviso cuando la carga se borró, y con ella su liquidación. */
export const SETTLEMENT_GONE = 'Esa liquidación ya no existe: se eliminó la carga.';

/** Qué tiene que mostrar la pantalla después de tocar un tilde. */
export interface MarkPaidResult {
  /** La liquidación como quedó, si el cambio se guardó. */
  settlement?: Settlement;
  /** Lo que hay ahora en el servidor, si se volvió a leer. */
  dashboard?: Dashboard;
  /** El aviso para el usuario, o null si no hace falta. */
  error: string | null;
  /** La liquidación ya no existe: se borró la carga. */
  gone?: boolean;
}

/**
 * Tilda o destilda un pago. Lo usan las dos pantallas que muestran el desglose.
 *
 * Si no sale bien, vuelve a leer lo que hay en el servidor:
 * - 404: la liquidación se recalculó mientras estaba en pantalla (cada recálculo
 *   crea las partes de nuevo, con otro id) o se borró. El pago no se vuelve a
 *   marcar solo: el monto pudo cambiar, y quien cobra lo tiene que ver antes.
 * - Otro error: avisa en el acto y relee por detrás. Sin conexión puede haberse
 *   perdido solo la respuesta, con el cambio ya guardado.
 */
@Injectable({ providedIn: 'root' })
export class MarkPaidService {
  private settlements = inject(SettlementService);
  private vehicles = inject(VehicleService);

  /** Se tocó otro tilde: la relectura de un intento anterior ya no sirve. */
  private started = new Subject<void>();

  /** Emite el resultado; tras un error que no es 404, otra vez al releer. */
  mark(
    settlement: Settlement,
    detail: SettlementDetail,
    paid: boolean,
  ): Observable<MarkPaidResult> {
    this.started.next();
    return this.settlements.markDetailPaid(settlement.id, detail.id, paid).pipe(
      map((updated): MarkPaidResult => ({ settlement: updated, error: null })),
      tap(() => this.vehicles.invalidate(settlement.vehicle)),
      catchError((error: HttpErrorResponse) => {
        this.vehicles.invalidate(settlement.vehicle);
        const changed = error.status === 404;
        const failed: MarkPaidResult = {
          error: `No pudimos ${paid ? 'marcar' : 'desmarcar'} el pago. Probá de nuevo.`,
        };
        // la sesión venció: ya se está yendo al login
        if (error.status === 401) return of(failed);

        const reread = this.vehicles.dashboard(settlement.vehicle).pipe(
          map((dashboard) => this.compare(dashboard, settlement, detail, paid, changed, failed)),
          catchError(() =>
            changed
              ? of({ error: 'La liquidación cambió y no pudimos actualizarla. Probá de nuevo.' })
              : of(failed),
          ),
          takeUntil(this.started),
        );
        return changed ? reread : concat(of(failed), reread);
      }),
    );
  }

  private compare(
    dashboard: Dashboard,
    { id }: Settlement,
    { user }: SettlementDetail,
    paid: boolean,
    changed: boolean,
    failed: MarkPaidResult,
  ): MarkPaidResult {
    const current = dashboard.settlements.find((s) => s.id === id);
    if (!current) {
      return { dashboard, error: SETTLEMENT_GONE, gone: true };
    }
    if (changed) {
      const advice = paid ? 'y volvé a marcar el pago' : 'antes de desmarcar el pago';
      return { dashboard, error: `La liquidación se recalculó. Revisá los montos ${advice}.` };
    }
    const saved = current.details.find((d) => d.user === user)?.paid === paid;
    return { dashboard, error: saved ? null : failed.error };
  }
}
