import { CommonModule } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  OnInit,
  computed,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { catchError, forkJoin, of } from 'rxjs';

import { FuelLoad } from '../../../core/models/fuel-load.model';
import { GroupRole } from '../../../core/models/group.model';
import { Settlement, SettlementDetail } from '../../../core/models/settlement.model';
import { Dashboard } from '../../../core/models/vehicle.model';
import { AuthService } from '../../../core/services/auth.service';
import { FuelLoadService } from '../../../core/services/fuel-load.service';
import { MarkPaidService } from '../../../core/services/mark-paid.service';
import { VehicleService } from '../../../core/services/vehicle.service';
import { bringIntoView } from '../../../core/utils/bring-into-view';
import { formatDate } from '../../../core/utils/dates';
import { formatKm, formatMoney } from '../../../core/utils/format-args';
import { activeMemberIds } from '../../../core/utils/members';
import { canTogglePaid, paymentNote, pendingAmount } from '../../../core/utils/payments';
import { equalSplitNote } from '../../../core/utils/settlement-note';
import { ArgNumberPipe } from '../../../shared/pipes/arg-number.pipe';
import { BackButtonComponent } from '../../../shared/back-button/back-button.component';
import { BottomNavComponent } from '../../../shared/bottom-nav/bottom-nav.component';
import { ConfirmDialogComponent } from '../../../shared/confirm-dialog/confirm-dialog.component';
import { NotificationsBellComponent } from '../../../shared/notifications-bell/notifications-bell.component';

/** Marca en el dispositivo que la descripción larga de Cargas ya se mostró. */
const DESC_SEEN_KEY = 'kmsplit.pagos.descSeen';

@Component({
  selector: 'app-pagos',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    CommonModule,
    RouterLink,
    ArgNumberPipe,
    BackButtonComponent,
    BottomNavComponent,
    ConfirmDialogComponent,
    NotificationsBellComponent,
  ],
  templateUrl: './pagos.component.html',
  styleUrl: './pagos.component.scss',
})
export class PagosComponent implements OnInit {
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  private vehicleService = inject(VehicleService);
  private markPaid = inject(MarkPaidService);
  private fuelLoadService = inject(FuelLoadService);
  private auth = inject(AuthService);

  vehicleId = Number(this.route.snapshot.paramMap.get('id'));
  /** Desde dónde se abrió Pagos: 'inicio' o 'resumen' (default). */
  from = this.route.snapshot.queryParamMap.get('from') ?? 'resumen';
  profileBack = `/vehiculo/${this.vehicleId}/resumen/pagos${this.from === 'inicio' ? '?from=inicio' : '?from=resumen'}`;

  loading = signal(true);
  /** Primera visita: descripción larga. Visitas siguientes: texto corto. */
  showFullDesc = signal(!this.readDescSeen());

  /** Ruta de "volver" según el origen de la visita. */
  backRoute(): (string | number)[] {
    if (this.from === 'inicio') return ['/vehiculo', this.vehicleId];
    return ['/vehiculo', this.vehicleId, 'resumen'];
  }
  errorMessage = signal<string | null>(null);
  settlements = signal<Settlement[]>([]);
  fuelLoadsById = signal<Map<number, FuelLoad>>(new Map());
  currentUserId = signal<number | null>(null);
  /** Rol del usuario en el grupo del vehículo (para editar/eliminar cargas). */
  currentUserRole = signal<GroupRole | null>(null);
  markingPaidId = signal<number | null>(null);
  /** Integrantes activos hoy: al resto se le aclara que ya no está. */
  private activeMembers = signal<Set<number> | null>(null);

  isFormerMember(userId: number): boolean {
    const ids = this.activeMembers();
    return ids !== null && !ids.has(userId);
  }
  deleting = signal(false);
  deleteDialog = signal(false);
  /** Liquidación cuya carga se está por eliminar. */
  pendingDelete = signal<Settlement | null>(null);
  /** Aviso de una acción puntual (borrar): no reemplaza el listado. También el de
   *  la liquidación que se abrió desde otra pantalla y ya no existe. */
  actionError = signal<string | null>(
    (this.router.currentNavigation()?.extras.info as { notice?: string } | undefined)?.notice ??
      null,
  );
  private actionNotice = viewChild<ElementRef<HTMLElement>>('actionNotice');
  /** Aviso al tildar un pago: va en esa liquidación, al lado de lo que se tocó. */
  paidError = signal<{ settlementId: number; text: string } | null>(null);
  private paidNotice = viewChild<ElementRef<HTMLElement>>('paidNotice');
  /** IDs de liquidaciones expandidas. La primera (última) arranca abierta. */
  expandedIds = signal<Set<number>>(new Set());

  /** Saldo a pagar del usuario: lo que le falta pagar en cada liquidación. Si
   *  ya pagó una parte, suma solo la diferencia; lo que haya que devolverle no
   *  resta. */
  saldoAPagar = computed(() => {
    const uid = this.currentUserId();
    if (uid == null) return 0;
    let total = 0;
    for (const s of this.settlements()) {
      const detail = s.details?.find((d) => d.user === uid);
      if (detail) total += Math.max(pendingAmount(detail), 0);
    }
    return total;
  });

  constructor() {
    // lo que se tocó puede estar bastante más abajo que el aviso
    effect(() => bringIntoView(this.actionNotice()));
    effect(() => bringIntoView(this.paidNotice()));
  }

  ngOnInit(): void {
    this.markDescSeen();

    forkJoin({
      user: this.auth.fetchMe().pipe(catchError(() => of(null))),
      dashboard: this.vehicleService.dashboard(this.vehicleId),
    }).subscribe({
      next: ({ user, dashboard }) => {
        if (user) this.currentUserId.set(user.id);
        this.show(dashboard);
        const [latest] = this.settlements();
        if (latest) this.expandedIds.set(new Set([latest.id]));
        this.loading.set(false);
      },
      error: () => {
        this.errorMessage.set('No pudimos cargar las liquidaciones.');
        this.loading.set(false);
      },
    });
  }

  private show(dashboard: Dashboard): void {
    const membership = dashboard.group?.members.find((m) => m.user === this.currentUserId());
    this.currentUserRole.set(membership?.role ?? null);
    this.activeMembers.set(activeMemberIds(dashboard.group));
    const fuelLoads: FuelLoad[] = dashboard.fuel_loads ?? [];
    this.fuelLoadsById.set(new Map(fuelLoads.map((f) => [f.id, f])));
    this.settlements.set(dashboard.settlements ?? []);
  }

  isExpanded(id: number): boolean {
    return this.expandedIds().has(id);
  }

  toggle(id: number): void {
    this.expandedIds.update((set) => {
      const next = new Set(set);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  collapse(id: number): void {
    this.expandedIds.update((set) => {
      const next = new Set(set);
      next.delete(id);
      return next;
    });
  }

  fuelLoadFor(s: Settlement): FuelLoad | null {
    return this.fuelLoadsById().get(s.fuel_load) ?? null;
  }

  periodKm(s: Settlement): number {
    return Math.max(0, s.period_end_km - s.period_start_km);
  }

  pricePerLiter(s: Settlement): number | null {
    const liters = Number(this.fuelLoadFor(s)?.liters ?? 0);
    if (liters <= 0) return null;
    return Number(s.total_amount) / liters;
  }

  kmPerLiter(s: Settlement): number | null {
    const liters = Number(this.fuelLoadFor(s)?.liters ?? 0);
    if (liters <= 0) return null;
    const km = this.periodKm(s);
    if (km <= 0) return null;
    return km / liters;
  }

  splitNote(s: Settlement): string | null {
    return equalSplitNote(s);
  }

  sortedDetails(s: Settlement): SettlementDetail[] {
    return [...(s.details ?? [])].sort((a, b) => Number(b.amount_owed) - Number(a.amount_owed));
  }

  /** "Pagó $X · faltan $Y" o "… hay que devolverle $Y", si corresponde. */
  paymentNote(detail: SettlementDetail): string | null {
    return paymentNote(detail);
  }

  canTogglePaid(detail: SettlementDetail): boolean {
    return canTogglePaid(detail);
  }

  unpaidNames(s: Settlement): string[] {
    return [...(s.details ?? [])]
      .filter((d) => pendingAmount(d) !== 0)
      .sort((a, b) => Number(b.amount_owed) - Number(a.amount_owed))
      .map((d) => d.user_name);
  }

  canMarkPaid(s: Settlement): boolean {
    const uid = this.currentUserId();
    return uid != null && s.loaded_by === uid;
  }

  /** Sólo la última liquidación se puede editar/eliminar, y sólo owner/admin. */
  isLastSettlement(s: Settlement): boolean {
    return !this.settlements().some((x) => x.id > s.id);
  }

  canManage(s: Settlement): boolean {
    const role = this.currentUserRole();
    return (role === 'owner' || role === 'admin') && this.isLastSettlement(s);
  }

  editLoad(s: Settlement): void {
    if (!this.canManage(s)) return;
    this.actionError.set(null);
    // `from=pagos` hace que el form de carga vuelva acá al guardar o cancelar.
    this.router.navigate(['/vehiculo', this.vehicleId, 'carga'], {
      queryParams: {
        edit: s.fuel_load,
        liquidacion: s.id,
        from: 'pagos',
        pagosFrom: this.from,
      },
    });
  }

  confirmDelete(s: Settlement): void {
    if (!this.canManage(s)) return;
    this.actionError.set(null);
    this.pendingDelete.set(s);
    this.deleteDialog.set(true);
  }

  /** Mensaje del diálogo (texto plano: el componente compartido no renderiza HTML). */
  confirmDeleteMessage(): string {
    const s = this.pendingDelete();
    if (!s) return '';
    return `¿Seguro que querés eliminar la carga que originó esta liquidación del ${s.period_start_km} al ${s.period_end_km} km?`;
  }

  cancelDelete(): void {
    this.deleteDialog.set(false);
    this.pendingDelete.set(null);
  }

  doDelete(): void {
    const s = this.pendingDelete();
    if (!s) return;
    this.deleting.set(true);
    this.actionError.set(null);
    this.fuelLoadService.delete(s.fuel_load).subscribe({
      next: () => {
        this.deleting.set(false);
        this.deleteDialog.set(false);
        this.pendingDelete.set(null);
        // Quitamos la tarjeta sin salir de Cargas; el resto de las
        // liquidaciones no cambia (sólo se puede borrar la última).
        this.settlements.update((list) => list.filter((x) => x.id !== s.id));
        this.fuelLoadsById.update((map) => {
          const next = new Map(map);
          next.delete(s.fuel_load);
          return next;
        });
        this.expandedIds.update((set) => {
          const next = new Set(set);
          next.delete(s.id);
          return next;
        });
        this.vehicleService.invalidate(this.vehicleId);
      },
      error: () => {
        this.deleting.set(false);
        this.deleteDialog.set(false);
        this.pendingDelete.set(null);
        this.actionError.set(
          'No se pudo eliminar la carga. Quizás dejó de ser la última carga del vehículo.',
        );
      },
    });
  }

  /** Info básica igual que en la parte de liquidaciones dentro de carga. */
  settlementLabel(s: Settlement): string {
    const date = s.load_date ? formatDate(s.load_date) : '';
    const who = s.loaded_by_name ?? '';
    return `${date} · ${who} · $${formatMoney(s.total_amount)} · ${formatKm(s.period_end_km)} km`;
  }

  isSettlementPaid(s: Settlement): boolean {
    if (!s.details || s.details.length === 0) return s.status === 'pagado';
    return s.details.every((d) => pendingAmount(d) === 0);
  }

  markDetailPaid(s: Settlement, detailId: number, paid: boolean): void {
    if (!this.canMarkPaid(s)) return;
    const detail = s.details?.find((d) => d.id === detailId);
    if (!detail || !canTogglePaid(detail)) return;
    this.markingPaidId.set(detailId);
    this.paidError.set(null);
    this.actionError.set(null);
    this.markPaid.mark(s, detail, paid).subscribe(({ settlement, dashboard, error, gone }) => {
      this.markingPaidId.set(null);
      if (settlement) {
        this.settlements.update((list) =>
          list.map((x) => (x.id === settlement.id ? settlement : x)),
        );
      }
      if (dashboard) this.show(dashboard);
      if (gone) this.actionError.set(error);
      this.paidError.set(error && !gone ? { settlementId: s.id, text: error } : null);
    });
  }

  /** localStorage puede fallar en modo privado o con permisos bloqueados:
   *  en ese caso cae siempre en la descripción larga. */
  private readDescSeen(): boolean {
    try {
      return localStorage.getItem(DESC_SEEN_KEY) === '1';
    } catch {
      return false;
    }
  }

  private markDescSeen(): void {
    try {
      localStorage.setItem(DESC_SEEN_KEY, '1');
    } catch {
      // sin storage: la próxima visita vuelve a mostrar la descripción larga
    }
  }
}
