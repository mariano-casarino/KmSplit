import { CommonModule } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  OnInit,
  computed,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import { catchError, forkJoin, of } from 'rxjs';

import { FuelLoad } from '../../../core/models/fuel-load.model';
import { Settlement, SettlementDetail } from '../../../core/models/settlement.model';
import { Dashboard } from '../../../core/models/vehicle.model';
import { AuthService } from '../../../core/services/auth.service';
import { FuelLoadService } from '../../../core/services/fuel-load.service';
import { MarkPaidService, SETTLEMENT_GONE } from '../../../core/services/mark-paid.service';
import { VehicleService } from '../../../core/services/vehicle.service';
import { bringIntoView } from '../../../core/utils/bring-into-view';
import { formatDate } from '../../../core/utils/dates';
import { activeMemberIds } from '../../../core/utils/members';
import { canTogglePaid, paymentNote, pendingAmount } from '../../../core/utils/payments';
import { equalSplitNote } from '../../../core/utils/settlement-note';
import { BottomNavComponent } from '../../../shared/bottom-nav/bottom-nav.component';
import { ArgNumberPipe } from '../../../shared/pipes/arg-number.pipe';
import { BackButtonComponent } from '../../../shared/back-button/back-button.component';
import { ConfirmDialogComponent } from '../../../shared/confirm-dialog/confirm-dialog.component';

@Component({
  selector: 'app-settlement-detail',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    CommonModule,
    BottomNavComponent,
    ArgNumberPipe,
    BackButtonComponent,
    ConfirmDialogComponent,
  ],
  templateUrl: './settlement-detail.component.html',
  styleUrl: './settlement-detail.component.scss',
})
export class SettlementDetailComponent implements OnInit {
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  private markPaid = inject(MarkPaidService);
  private fuelLoadService = inject(FuelLoadService);
  private vehicleService = inject(VehicleService);
  private auth = inject(AuthService);
  private destroyRef = inject(DestroyRef);

  vehicleId = Number(this.route.snapshot.paramMap.get('id'));
  settlementId = Number(this.route.snapshot.paramMap.get('settlementId'));

  /** Desde dónde se abrió la liquidación: 'carga', 'resumen' o 'historial'. */
  from = this.route.snapshot.queryParamMap.get('from') ?? 'historial';

  /** Ruta de "volver" según el origen de la visita. */
  backRoute(): (string | number)[] {
    if (this.from === 'carga') return ['/vehiculo', this.vehicleId, 'carga'];
    if (this.from === 'resumen') return ['/vehiculo', this.vehicleId, 'resumen'];
    return ['/vehiculo', this.vehicleId, 'historial'];
  }

  settlement = signal<Settlement | null>(null);
  fuelLoad = signal<FuelLoad | null>(null);
  loading = signal(true);
  errorMessage = signal<string | null>(null);
  /** Aviso al tildar un pago: no reemplaza la liquidación. */
  paidError = signal<string | null>(null);
  private paidNotice = viewChild<ElementRef<HTMLElement>>('paidNotice');
  /** Aviso al eliminar la carga: tampoco la reemplaza. */
  deleteError = signal<string | null>(null);
  private deleteNotice = viewChild<ElementRef<HTMLElement>>('deleteNotice');
  canManage = signal(false);
  canMarkPaid = signal(false);
  currentUserId = signal<number | null>(null);
  deleting = signal(false);
  deleteDialog = signal(false);
  markingPaidId = signal<number | null>(null);
  /** Integrantes activos hoy: al resto se le aclara que ya no está. */
  private activeMembers = signal<Set<number> | null>(null);

  /** "Pagó $X · faltan $Y" o "… hay que devolverle $Y", si corresponde. */
  paymentNote(detail: SettlementDetail): string | null {
    return paymentNote(detail);
  }

  canTogglePaid(detail: SettlementDetail): boolean {
    return canTogglePaid(detail);
  }

  isFormerMember(userId: number): boolean {
    const ids = this.activeMembers();
    return ids !== null && !ids.has(userId);
  }

  readonly formatDate = formatDate;

  periodKm = computed(() => {
    const s = this.settlement();
    if (!s) return 0;
    return Math.max(0, s.period_end_km - s.period_start_km);
  });

  pricePerLiter = computed(() => {
    const s = this.settlement();
    const f = this.fuelLoad();
    const liters = Number(f?.liters ?? 0);
    if (!s || liters <= 0) return null;
    return s.total_amount / liters;
  });

  kmPerLiter = computed(() => {
    const f = this.fuelLoad();
    const liters = Number(f?.liters ?? 0);
    if (liters <= 0) return null;
    const km = this.periodKm();
    if (km <= 0) return null;
    return km / liters;
  });

  splitNote = computed(() => {
    const s = this.settlement();
    return s ? equalSplitNote(s) : null;
  });

  sortedDetails = computed(() => {
    const s = this.settlement();
    if (!s) return [];
    return [...s.details].sort((a, b) => Number(b.amount_owed) - Number(a.amount_owed));
  });

  unpaidNames = computed(() => {
    const s = this.settlement();
    if (!s) return [];
    return [...s.details]
      .filter((d) => pendingAmount(d) !== 0)
      .sort((a, b) => Number(b.amount_owed) - Number(a.amount_owed))
      .map((d) => d.user_name);
  });

  constructor() {
    // lo que se tocó puede estar bastante más abajo que el aviso
    effect(() => bringIntoView(this.paidNotice()));
    effect(() => bringIntoView(this.deleteNotice()));
  }

  ngOnInit(): void {
    // dashboard() trae vehicle + group + todos los settlements (con detalles)
    // en 1 sola request; extraemos el que corresponde a esta URL. fetchMe es
    // resiliente: si falla, la liquidación igual se muestra (solo se ocultan
    // los botones de editar/eliminar).
    forkJoin({
      user: this.auth.fetchMe().pipe(catchError(() => of(null))),
      dashboard: this.vehicleService.dashboard(this.vehicleId),
    }).subscribe({
      next: ({ user, dashboard }) => {
        if (user) this.currentUserId.set(user.id);
        const settlement = this.show(dashboard);

        if (!settlement) {
          this.errorMessage.set('No pudimos cargar esta liquidación.');
          this.loading.set(false);
          return;
        }

        this.fuelLoadService
          .get(settlement.fuel_load)
          .pipe(catchError(() => of(null)))
          .subscribe({
            next: (fl) => {
              this.fuelLoad.set(fl);
              if (fl && user && fl.loaded_by === user.id) {
                this.canMarkPaid.set(true);
              }
            },
          });

        if (!user) {
          this.loading.set(false);
          return;
        }
        if (!this.fuelLoad() && settlement.fuel_load) {
          this.fuelLoadService
            .get(settlement.fuel_load)
            .pipe(catchError(() => of(null)))
            .subscribe({
              next: (fl) => {
                this.fuelLoad.set(fl);
                if (fl && fl.loaded_by === user.id) {
                  this.canMarkPaid.set(true);
                }
                this.loading.set(false);
              },
              error: () => this.loading.set(false),
            });
          return;
        }
        this.loading.set(false);
      },
      error: () => {
        this.errorMessage.set('No pudimos cargar esta liquidación.');
        this.loading.set(false);
      },
    });
  }

  /** Muestra la liquidación como está en ese dashboard, o devuelve null si no está. */
  private show({ group, settlements }: Dashboard): Settlement | null {
    const settlement = settlements.find((s) => s.id === this.settlementId);
    if (!settlement) return null;

    this.settlement.set(settlement);
    this.activeMembers.set(activeMemberIds(group));
    const membership = group.members.find((m) => m.user === this.currentUserId());
    // Editar/eliminar una liquidación solo aplica si es la última del
    // vehículo: si hay otra más reciente, el backend no la deja borrar.
    const isLastSettlement = !settlements.some((s) => s.id > settlement.id);
    this.canManage.set(
      (membership?.role === 'owner' || membership?.role === 'admin') && isLastSettlement,
    );
    return settlement;
  }

  toggleStatus(): void {
    // Ya no se usa desde la UI
  }

  markDetailPaid(detailId: number, paid: boolean): void {
    const current = this.settlement();
    if (!current || !this.canMarkPaid()) return;
    const detail = current.details.find((d) => d.id === detailId);
    if (!detail || !canTogglePaid(detail)) return;
    this.markingPaidId.set(detailId);
    this.paidError.set(null);
    this.deleteError.set(null);
    this.markPaid.mark(current, detail, paid).subscribe((result) => {
      // si ya se fue de esta pantalla, no lo lleva a otra
      if (this.destroyRef.destroyed) return;
      this.markingPaidId.set(null);
      if (result.gone) {
        this.leaveDeleted();
        return;
      }
      if (result.settlement) this.settlement.set(result.settlement);
      if (result.dashboard) this.refresh(result.dashboard);
      this.paidError.set(result.error);
    });
  }

  /** Muestra lo que se volvió a leer, o sale si la liquidación ya no está. */
  private refresh(dashboard: Dashboard): void {
    const settlement = this.show(dashboard);
    if (!settlement) {
      this.leaveDeleted();
      return;
    }
    const load = dashboard.fuel_loads.find((f) => f.id === settlement.fuel_load);
    if (load) this.fuelLoad.set(load);
  }

  /** La carga se borró y no queda nada para mostrar acá: el aviso va en la lista,
   *  y "atrás" no vuelve a una liquidación que no existe. Va en info y no en
   *  state, que queda en el historial: se repetiría al recargar o al volver. */
  private leaveDeleted(): void {
    this.router.navigate(['/vehiculo', this.vehicleId, 'resumen', 'pagos'], {
      replaceUrl: true,
      info: { notice: SETTLEMENT_GONE },
    });
  }

  editLoad(): void {
    const settlement = this.settlement();
    if (!settlement) return;
    this.router.navigate(['/vehiculo', this.vehicleId, 'carga'], {
      queryParams: {
        edit: settlement.fuel_load,
        liquidacion: settlement.id,
        from: this.from,
      },
    });
  }

  confirmDelete(): void {
    const settlement = this.settlement();
    if (!settlement) return;
    this.deleteError.set(null);
    this.deleteDialog.set(true);
  }

  /** Mensaje del diálogo (texto plano: el componente compartido no renderiza HTML). */
  confirmDeleteMessage(): string {
    const settlement = this.settlement();
    if (!settlement) return '';
    return `¿Seguro que querés eliminar la carga que originó esta liquidación del ${settlement.period_start_km} al ${settlement.period_end_km} km?`;
  }

  cancelDelete(): void {
    this.deleteDialog.set(false);
  }

  doDelete(): void {
    const settlement = this.settlement();
    if (!settlement) return;
    this.deleting.set(true);
    this.fuelLoadService.delete(settlement.fuel_load).subscribe({
      next: () => {
        // borramos una carga -> sus viajes/liquidaciones salen del dashboard
        this.vehicleService.invalidate(this.vehicleId);
        if (this.destroyRef.destroyed) return;
        this.deleting.set(false);
        this.router.navigate(this.backRoute());
      },
      error: (error: HttpErrorResponse) => {
        this.vehicleService.invalidate(this.vehicleId);
        if (this.destroyRef.destroyed) return;
        this.deleting.set(false);
        this.deleteDialog.set(false);
        if (error.status === 404) {
          this.leaveDeleted();
          return;
        }
        this.deleteError.set(
          error.status === 403
            ? 'No se pudo eliminar la carga. Quizás dejó de ser la última carga del vehículo.'
            : 'No pudimos eliminar la carga. Probá de nuevo.',
        );
        // con 401 la sesión venció: ya se está yendo al login
        if (error.status !== 401) this.rereadAfterDelete(settlement);
      },
    });
  }

  /** Puede haberse perdido solo la respuesta, con la carga ya eliminada, o haber
   *  una carga más nueva: ahí los botones no van más. */
  private rereadAfterDelete(before: Settlement): void {
    this.vehicleService
      .dashboard(this.vehicleId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (dashboard) => {
          // si mientras tanto tildó un pago, lo que se leyó puede ser anterior
          if (this.settlement() === before) this.refresh(dashboard);
        },
        // queda el aviso y lo que ya estaba en pantalla
        error: () => undefined,
      });
  }
}
