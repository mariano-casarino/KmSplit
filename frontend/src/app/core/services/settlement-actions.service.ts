import { HttpErrorResponse } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, Subject, catchError, concat, map, of, takeUntil, tap } from 'rxjs';

import { Settlement, SettlementDetail } from '../models/settlement.model';
import { Dashboard } from '../models/vehicle.model';
import { FuelLoadService } from './fuel-load.service';
import { SettlementService } from './settlement.service';
import { VehicleService } from './vehicle.service';

/** Aviso cuando la carga se borró, y con ella su liquidación. */
export const SETTLEMENT_GONE = 'Esa liquidación ya no existe: se eliminó la carga.';

/** Qué tiene que mostrar la pantalla después de tildar un pago o de eliminar. */
export interface SettlementActionResult {
  /** La liquidación como quedó, si se guardó el pago. */
  settlement?: Settlement;
  /** Lo que hay ahora en el servidor, si se volvió a leer. */
  dashboard?: Dashboard;
  /** El aviso para el usuario, o null si no hace falta. */
  error: string | null;
  /** La liquidación ya no existe: la carga se borró antes, o se perdió la
   *  respuesta a este pedido. */
  gone?: boolean;
}

/**
 * Tildar un pago y eliminar la carga. Lo usan las dos pantallas que muestran el
 * desglose.
 *
 * Si no sale bien, vuelve a leer lo que hay en el servidor:
 * - 404: la carga ya no está o, al tildar, la liquidación se recalculó mientras
 *   estaba en pantalla (cada recálculo crea las partes de nuevo, con otro id). El
 *   pago no se vuelve a marcar solo: el monto pudo cambiar, y quien cobra lo tiene
 *   que ver antes.
 * - Otro error: avisa en el acto y relee por detrás. Sin conexión puede haberse
 *   perdido solo la respuesta, con el cambio ya guardado.
 */
@Injectable({ providedIn: 'root' })
export class SettlementActionsService {
  private settlements = inject(SettlementService);
  private fuelLoads = inject(FuelLoadService);
  private vehicles = inject(VehicleService);

  /** Se tocó otra cosa: la relectura de un intento anterior ya no sirve. */
  private started = new Subject<void>();

  /** Emite el resultado; tras un error que no es 404, otra vez al releer. */
  markPaid(
    settlement: Settlement,
    detail: SettlementDetail,
    paid: boolean,
  ): Observable<SettlementActionResult> {
    this.started.next();
    return this.settlements.markDetailPaid(settlement.id, detail.id, paid).pipe(
      map((updated): SettlementActionResult => ({ settlement: updated, error: null })),
      tap(() => this.vehicles.invalidate(settlement.vehicle)),
      catchError(({ status }: HttpErrorResponse) => {
        const failed = `No pudimos ${paid ? 'marcar' : 'desmarcar'} el pago. Probá de nuevo.`;
        const advice = paid ? 'y volvé a marcar el pago' : 'antes de desmarcar el pago';
        return this.recover(status, settlement, failed, {
          unread: { error: 'La liquidación cambió y no pudimos actualizarla. Probá de nuevo.' },
          notice: (current) => {
            if (status === 404) return `La liquidación se recalculó. Revisá los montos ${advice}.`;
            const saved = current.details.find((d) => d.user === detail.user)?.paid === paid;
            return saved ? null : failed;
          },
        });
      }),
    );
  }

  /** Elimina la carga que originó la liquidación. Emite igual que `markPaid`. */
  deleteLoad(settlement: Settlement): Observable<SettlementActionResult> {
    this.started.next();
    return this.fuelLoads.delete(settlement.fuel_load).pipe(
      map((): SettlementActionResult => ({ error: null })),
      // sus viajes y su liquidación salen del dashboard
      tap(() => this.vehicles.invalidate(settlement.vehicle)),
      catchError(({ status }: HttpErrorResponse) => {
        const failed =
          status === 403
            ? 'No se pudo eliminar la carga. Quizás dejó de ser la última carga del vehículo.'
            : 'No pudimos eliminar la carga. Probá de nuevo.';
        return this.recover(status, settlement, failed, {
          unread: { error: SETTLEMENT_GONE, gone: true },
          notice: () => failed,
        });
      }),
    );
  }

  /** `unread`: qué decir tras un 404 si no se puede releer. `notice`: qué decir
   *  con la liquidación como está ahora. */
  private recover(
    status: number,
    { id, vehicle }: Settlement,
    failed: string,
    after: {
      unread: SettlementActionResult;
      notice: (current: Settlement) => string | null;
    },
  ): Observable<SettlementActionResult> {
    this.vehicles.invalidate(vehicle);
    // la sesión venció: ya se está yendo al login
    if (status === 401) return of({ error: failed });

    const missing = status === 404;
    const reread = this.vehicles.dashboard(vehicle).pipe(
      map((dashboard): SettlementActionResult => {
        const current = dashboard.settlements.find((s) => s.id === id);
        return current
          ? { dashboard, error: after.notice(current) }
          : { dashboard, error: SETTLEMENT_GONE, gone: true };
      }),
      catchError(() => of(missing ? after.unread : { error: failed })),
      takeUntil(this.started),
    );
    return missing ? reread : concat(of({ error: failed }), reread);
  }
}
