import { CommonModule } from '@angular/common';
import {
  AfterViewInit,
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  Injector,
  OnDestroy,
  OnInit,
  ViewChild,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { catchError, forkJoin, of } from 'rxjs';

import { FuelLoad } from '../../core/models/fuel-load.model';
import { Group, GroupRole } from '../../core/models/group.model';
import { Settlement } from '../../core/models/settlement.model';
import { Trip } from '../../core/models/trip.model';
import { Vehicle } from '../../core/models/vehicle.model';
import { AuthService } from '../../core/services/auth.service';
import { VehicleService } from '../../core/services/vehicle.service';
import { BottomNavComponent } from '../../shared/bottom-nav/bottom-nav.component';
import { AvatarComponent } from '../../shared/avatar/avatar.component';
import { NotificationsBellComponent } from '../../shared/notifications-bell/notifications-bell.component';
import { ArgNumberPipe } from '../../shared/pipes/arg-number.pipe';
import { BackButtonComponent } from '../../shared/back-button/back-button.component';
import { avatarColor } from '../../shared/avatar/avatar.util';
import { formatKm, formatMoney } from '../../core/utils/format-args';
import { estimateOpenPeriod } from '../../core/utils/consumption';
import {
  createFlashHighlight,
  isoDaysAgo,
  parseHighlightRequest,
  periodGaps,
  recordKey,
  recordViewSegments,
  recordViewToOpen,
  resolveHighlightKey,
  WEEK_DAYS,
  type InlineGap,
  type SettlementPeriodRange,
  type TripKmRange,
} from '../../core/utils/records';

type PeriodKey = 'semana' | 'mes' | '3meses';

interface RecentRecord {
  id: string;
  date: string;
  sortKey: number;
  type: 'trip' | 'fuel';
  userName: string;
  userId: number;
  label: string;
  /** Km que ocupa el registro: inicio/fin del viaje u odómetro de la carga. */
  minKm: number;
  maxKm: number;
  tripId?: number;
  settlementId?: number;
  clickable: boolean;
}

/** Fila de la lista "Últimos registros": un registro, o un hueco de km sin
 *  registrar entre dos de ellos (mismo criterio que el historial). */
type SummaryRow =
  | { kind: 'record'; id: string; record: RecentRecord; gapLine: boolean }
  | { kind: 'gap'; id: string; gap: InlineGap };

@Component({
  selector: 'app-summary',
  standalone: true,
  imports: [
    CommonModule,
    RouterLink,
    ArgNumberPipe,
    BackButtonComponent,
    BottomNavComponent,
    NotificationsBellComponent,
  ],
  templateUrl: './summary.component.html',
  styleUrl: './summary.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SummaryComponent implements OnInit, AfterViewInit, OnDestroy {
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  private vehicleService = inject(VehicleService);
  private auth = inject(AuthService);

  vehicleId = Number(this.route.snapshot.paramMap.get('id'));

  /** Pantalla exacta desde la que se abre el perfil, para que su botón de
   *  atrás devuelva al resumen y no a la lista de vehículos. */
  profileBack = `/vehiculo/${this.vehicleId}/resumen`;

  vehicle = signal<Vehicle | null>(null);
  group = signal<Group | null>(null);
  trips = signal<Trip[]>([]);
  fuelLoads = signal<FuelLoad[]>([]);
  settlements = signal<Settlement[]>([]);
  fuelLoadToSettlement = signal<Map<number, number>>(new Map());
  loading = signal(true);
  errorMessage = signal<string | null>(null);
  currentUserRole = signal<GroupRole | null>(null);

  selectedPeriod = signal<PeriodKey>('semana');

  /** Resaltado temporal del registro al que se llegó desde una notificación
   *  (?highlight=trip-12): se enciende y se apaga solo. Al apagarse saca el
   *  ?highlight de la URL, para que tocar dos veces la misma notificación
   *  vuelva a encenderlo. */
  private readonly flashHighlight = createFlashHighlight(() => this.dropHighlightParam());
  readonly highlightedKey = this.flashHighlight.highlightedKey;
  private highlight: string | null = this.route.snapshot.queryParamMap.get('highlight');

  /** Barrita de scroll propia, superpuesta DENTRO de la caja de "Últimos
   *  registros": la barra nativa está oculta (su canaleta en PC y su
   *  scrollbar overlay en mobile recortaban el fondo de las filas y la banda
   *  del hueco no llegaba al borde).
   *  - Android/iOS: se ve todo el tiempo que haya scroll (6+ registros);
   *    si entran todos los registros, no aparece.
   *  - PC: solo mientras el usuario está scrolleando (la barra del sistema
   *    no se puede volver "transitoria" con CSS en escritorio). */
  readonly thumbTop = signal(0);
  readonly thumbHeight = signal(0);
  readonly listHasOverflow = signal(false);
  readonly listScrolling = signal(false);

  @ViewChild('recordsList') private recordsList?: ElementRef<HTMLDivElement>;

  private readonly injector = inject(Injector);
  private listResizeObserver?: ResizeObserver;
  private thumbHideTimer?: ReturnType<typeof setTimeout>;

  /** Las filas pueden cambiar sin que la caja cambie de tamaño (carga
   *  inicial, regreso desde otra pantalla): ResizeObserver no se entera
   *  porque el alto está fijado con max-height, así que se vuelve a medir la
   *  barrita después de pintar. */
  private readonly rowsEffect = effect(() => {
    this.recordRows();
    afterNextRender(() => this.syncThumb(), { injector: this.injector });
  });

  private currentUserId = signal(0);
  private periodDays: Record<PeriodKey, number> = { semana: 7, mes: 30, '3meses': 90 };

  /** Índice user_id -> nombre del grupo: memberName() se llama una vez por
   *  registro en cada reconstrucción, y con `find()` lineal eso es
   *  O(registros × miembros). */
  private readonly memberNames = computed(() => {
    const mapa = new Map<number, string>();
    for (const m of this.group()?.members ?? []) {
      mapa.set(m.user, m.user_name);
    }
    return mapa;
  });

  ngOnInit(): void {
    // Si ya estamos en el resumen y se toca otra notificación, Angular
    // reutiliza esta misma instancia (misma ruta, distinto query param): hay
    // que volver a resolver el resaltado en cada cambio de ?highlight, si no
    // no se ve nada.
    this.route.queryParamMap.subscribe((params) => {
      this.highlight = params.get('highlight');
      if (!this.loading()) this.resolveHighlight();
    });

    // dashboard() trae vehicle+group+trips+fuelLoads+settlements en 1 request;
    // fetchMe es resiliente: si falla, el resumen igual se muestra.
    forkJoin({
      user: this.auth.fetchMe().pipe(catchError(() => of(null))),
      dashboard: this.vehicleService.dashboard(this.vehicleId),
    }).subscribe({
      next: ({ user, dashboard }) => {
        const { vehicle, group, trips, fuel_loads, settlements } = dashboard;
        this.vehicle.set(vehicle);
        this.group.set(group);
        this.trips.set(trips);
        this.fuelLoads.set(fuel_loads);
        this.settlements.set(settlements);
        this.fuelLoadToSettlement.set(
          new Map(settlements.map((s) => [s.fuel_load, s.id])),
        );

        if (user) this.currentUserId.set(user.id);
        const membership = user
          ? group.members.find((m) => m.user === user.id)
          : undefined;
        this.currentUserRole.set(membership?.role ?? null);
        this.loading.set(false);
        this.resolveHighlight();
      },
      error: () => {
        this.errorMessage.set('No pudimos cargar el resumen.');
        this.loading.set(false);
      },
    });
  }

  ngAfterViewInit(): void {
    this.syncThumb();
    const el = this.recordsList?.nativeElement;
    if (el && typeof ResizeObserver !== 'undefined') {
      // si cambia el tamaño de la caja (p. ej. la ventana), se vuelve a medir
      this.listResizeObserver = new ResizeObserver(() => this.syncThumb());
      this.listResizeObserver.observe(el);
    }
  }

  ngOnDestroy(): void {
    this.flashHighlight.clear();
    this.listResizeObserver?.disconnect();
    clearTimeout(this.thumbHideTimer);
  }

  // El backend ya devuelve los settlements ordenados por -created_at,
  // así que el primero de la lista es siempre el más reciente.
  get latestSettlement(): Settlement | null {
    return this.settlements()[0] ?? null;
  }

  /** Últimos registros de los últimos 7 días con la misma forma y reglas de
   *  navegación que el historial: orden por km (el más reciente, más cerca del
   *  odómetro, va primero).
   *
   *  No se corta en N: el box del resumen tiene scroll y muestra ~6 filas.
   *
   *  `computed` y no getter: el template lo pedía 2 veces por pasada de change
   *  detection (el `@if` de vacío y el `@for`) y cada vez armaba un map+sort de
   *  todos los viajes y todas las cargas. */
  readonly recentRecords = computed<RecentRecord[]>(() => {
    const role = this.currentUserRole();
    const canEditAny = role === 'owner' || role === 'admin';
    const currentUserId = this.currentUserId();
    const memberName = (userId: number) => this.memberNames().get(userId) ?? 'Usuario';
    const cutoff = isoDaysAgo(WEEK_DAYS);

    const tripRecords: RecentRecord[] = this.trips()
      .filter((t) => t.trip_date >= cutoff)
      .map((t) => ({
        id: recordKey('trip', t.id),
        date: t.trip_date,
        sortKey: t.start_km,
        type: 'trip' as const,
        userName: memberName(t.user),
        userId: t.user,
        label: `${formatKm(t.start_km)} → ${formatKm(t.end_km)} / ${formatKm(t.km_traveled)} km `,
        minKm: t.start_km,
        maxKm: t.end_km,
        tripId: t.id,
        // un miembro puede editar sus propios viajes (igual que en el historial),
        // aunque no pueda tocar los de los demás
        clickable: canEditAny || t.user === currentUserId,
      }));

    const fuelLoadToSettlement = this.fuelLoadToSettlement();
    const fuelRecords: RecentRecord[] = this.fuelLoads()
      .filter((f) => f.load_date >= cutoff)
      .map((f) => {
        const settlementId = fuelLoadToSettlement.get(f.id);
        return {
          id: recordKey('fuel', f.id),
          date: f.load_date,
          sortKey: f.odometer_km,
          type: 'fuel' as const,
          userName: memberName(f.loaded_by),
          userId: f.loaded_by,
          label: `$${formatMoney(f.amount)}`,
          minKm: f.odometer_km,
          maxKm: f.odometer_km,
          settlementId,
          clickable: !!settlementId,
        };
      });

    return [...tripRecords, ...fuelRecords].sort((a, b) => {
      if (a.sortKey !== b.sortKey) return b.sortKey - a.sortKey;
      return a.date < b.date ? -1 : a.date > b.date ? 1 : 0;
    });
  });

  /**
   * Los últimos registros con los huecos de km sin registrar insertados
   * EXACTAMENTE entre las filas que los tienen, como en el historial: así se
   * cargan desde acá mismo sin entrar al historial.
   *
   * Los huecos se calculan por período (últimas 2 liquidaciones + período
   * abierto), recortando los viajes al rango de cada período: así una carga
   * de combustible que cae en el medio de un viaje NO inventa un hueco desde
   * el inicio del período. Es el mismo criterio que el historial.
   *
   * La banda solo se muestra si los DOS extremos están en la lista de los
   * últimos 7 días: el registro de arriba (el que empieza donde termina el
   * hueco) y el de abajo (el que termina donde empieza). Si el de abajo no
   * está visible, el separador naranja igual avisa. Como la lista vive en un
   * box con scroll, agregar filas no le quita espacio al resto de pantalla.
   *
   * `gapLine` decide dónde vive la barrita naranja de ese registro: si le
   * sigue una banda, la línea se "muda" al pie de la banda (debajo de los km
   * sin registrar); si no, queda en su separador de siempre.
   */
  readonly recordRows = computed<SummaryRow[]>(() => {
    const records = this.recentRecords();
    const { bands, gapLines } = this.gapsForRecords(records);

    const rows: SummaryRow[] = [];
    for (const record of records) {
      const hasBand = bands.has(record.id);
      rows.push({
        kind: 'record',
        id: record.id,
        record,
        gapLine: gapLines.has(record.id) && !hasBand,
      });
      const gap = bands.get(record.id);
      if (gap) rows.push({ kind: 'gap', id: gap.id, gap });
    }
    return rows;
  });

  /** Períodos sobre los que se calculan los huecos: las últimas 2
   *  liquidaciones cerradas + el período abierto, igual que el historial.
   *  El período abierto arranca en `vehicle.current_km` (el último
   *  checkpoint, o sea el odómetro de la última carga). */
  private gapPeriods(): SettlementPeriodRange[] {
    const vehicle = this.vehicle();
    if (!vehicle) return [];

    const periods: SettlementPeriodRange[] = this.settlements()
      .slice()
      .sort((a, b) => a.period_start_km - b.period_start_km)
      .slice(-2)
      .map((s) => ({
        settlementId: s.id,
        startKm: s.period_start_km,
        endKm: s.period_end_km,
      }));

    periods.push({ settlementId: null, startKm: vehicle.current_km, endKm: null });
    return periods;
  }

  /**
   * Calcula los huecos reales por período y los mapea a las filas visibles:
   *
   *  - `bands`: id del registro de arriba -> banda a insertar debajo.
   *  - `gapLines`: ids de registros que llevan la línea naranja aunque la
   *    banda no se muestre (porque el extremo de abajo no está en 7 días).
   *
   * El registro de arriba es el último (en orden de pantalla) que empieza
   * exactamente donde termina el hueco. Si hay una carga y un viaje en el
   * mismo km, la banda queda después del que está más abajo.
   */
  private gapsForRecords(records: readonly RecentRecord[]): {
    bands: Map<string, InlineGap>;
    gapLines: Set<string>;
  } {
    const trips: TripKmRange[] = this.trips().map((t) => ({
      id: t.id,
      startKm: t.start_km,
      endKm: t.end_km,
    }));

    const bands = new Map<string, InlineGap>();
    const gapLines = new Set<string>();

    for (const gap of periodGaps(trips, this.gapPeriods())) {
      let above: RecentRecord | null = null;
      for (const record of records) {
        if (record.minKm === gap.gapEndKm) above = record;
      }
      if (!above) continue;

      gapLines.add(above.id);

      const below = records.find((record) => record.maxKm === gap.gapStartKm);
      if (!below) continue;

      bands.set(above.id, {
        id: gap.id,
        afterRecordId: above.id,
        belowRecordId: below.id,
        gapStartKm: gap.gapStartKm,
        gapEndKm: gap.gapEndKm,
        gapSize: gap.gapSize,
      });
    }

    return { bands, gapLines };
  }

  /**
   * Al llegar desde una notificación (?highlight=trip-12) se resalta ese
   * registro. Si no está entre los últimos del resumen se baja a "últimos 7
   * días"; si tampoco aparece ahí, ese componente lo baja al historial
   * completo. Así el usuario siempre aterriza viendo el registro.
   */
  private resolveHighlight(): void {
    const request = parseHighlightRequest(this.highlight);
    if (!request) {
      this.flashHighlight.clear();
      return;
    }

    const key = resolveHighlightKey(request, this.recentRecords());
    if (key) {
      this.flashHighlight.flash(key);
      this.scrollToRecord(key);
      return;
    }

    this.router.navigate(
      recordViewSegments(this.vehicleId, recordViewToOpen('resumen', false)),
      { queryParams: { highlight: this.highlight } },
    );
  }

  private scrollToRecord(key: string): void {
    // un tick después de pintar la fila, para que el DOM ya la tenga
    setTimeout(() => {
      document
        .getElementById(`record-${key}`)
        ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  }

  /** Saca el ?highlight de la URL (sin pilinga) cuando el resalte ya se
   *  apagó. Así, si se toca otra vez la misma notificación, el param cambia y
   *  el resalte se repite. */
  private dropHighlightParam(): void {
    this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { highlight: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  /** Abre el viaje en edición o la liquidación, igual que en el historial. */
  onRecordClick(record: RecentRecord): void {
    if (!record.clickable) return;
    if (record.type === 'trip' && record.tripId !== undefined) {
      this.router.navigate(['/vehiculo', this.vehicleId, 'viaje'], {
        queryParams: { tripId: record.tripId, returnTo: 'resumen' },
      });
    } else if (record.type === 'fuel' && record.settlementId !== undefined) {
      this.router.navigate(['/vehiculo', this.vehicleId, 'liquidacion', record.settlementId], {
        queryParams: { from: 'resumen' },
      });
    }
  }

  /** Abre el form de viaje con el km inicial y final del hueco ya prefijados
   *  (?kmInicio= & kmFin=), igual que en el historial. Al guardar, vuelve al
   *  resumen (returnTo), sin pasar por el historial. */
  onGapClick(gap: InlineGap): void {
    this.router.navigate(['/vehiculo', this.vehicleId, 'viaje'], {
      queryParams: { returnTo: 'resumen', kmInicio: gap.gapStartKm, kmFin: gap.gapEndKm },
    });
  }

  /** La lista scrolleó: recalcula la barrita y, en PC, la mantiene visible
   *  1 segundo desde el último movimiento (mientras el usuario hace scroll). */
  onListScroll(): void {
    this.syncThumb();
    this.listScrolling.set(true);
    clearTimeout(this.thumbHideTimer);
    this.thumbHideTimer = setTimeout(() => this.listScrolling.set(false), 1000);
  }

  /** Posición y alto de la barrita overlay según el scroll actual. Si no hay
   *  scroll (5 registros entran todos), no hay barrita. */
  private syncThumb(): void {
    const el = this.recordsList?.nativeElement;
    if (!el) return;

    const { scrollHeight, clientHeight } = el;
    const overflow = scrollHeight > clientHeight;
    this.listHasOverflow.set(overflow);

    if (!overflow) {
      this.thumbTop.set(0);
      this.thumbHeight.set(0);
      return;
    }

    // iOS deja el scrollTop en negativo (o más allá del máximo) mientras el
    // usuario hace el rebote: sin clampear, la barrita se escapaba del
    // recuadro de la caja al forzar arriba del inicio o abajo del final.
    const maxScroll = scrollHeight - clientHeight;
    const scrollTop = Math.min(Math.max(el.scrollTop, 0), maxScroll);

    // 2px de resguardo arriba y abajo: la barrita no se mete en las esquinas
    // redondeadas de la caja (queda siempre adentro del borde).
    const pad = 2;
    const track = clientHeight - pad * 2;
    const height = Math.min(
      track,
      Math.max(24, Math.round((clientHeight / scrollHeight) * track)),
    );
    const top =
      pad +
      (maxScroll > 0 ? Math.round((scrollTop / maxScroll) * (track - height)) : 0);

    // +1: el top del wrap es el borde de 1px; el área útil empieza después
    this.thumbTop.set(top + 1);
    this.thumbHeight.set(height);
  }

  /** Km por integrante en el período elegido (semana / mes / 3 meses).
   *
   *  `computed` y no getter: el template lo pedía 3 veces por pasada de change
   *  detection y cada llamada recorría TODOS los viajes y armaba un Map. */
  readonly usageByMember = computed(() => {
    const days = this.periodDays[this.selectedPeriod()];
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - days);
    const cutoffStr = cutoff.toISOString().slice(0, 10);

    const members = (this.group()?.members ?? []).filter((m) => m.is_active);
    const kmByUser = new Map<number, number>();

    for (const trip of this.trips()) {
      if (trip.trip_date >= cutoffStr) {
        kmByUser.set(trip.user, (kmByUser.get(trip.user) ?? 0) + trip.km_traveled);
      }
    }

    const total = Array.from(kmByUser.values()).reduce((sum, km) => sum + km, 0);

    return members.map((m) => {
      const km = kmByUser.get(m.user) ?? 0;
      return {
        userId: m.user,
        name: m.user_name,
        km,
        percentage: total > 0 ? Math.round((km / total) * 100) : 0,
        // mismo color que el avatar del integrante (estable por id de usuario)
        color: avatarColor(String(m.user)),
      };
    });
  });

  /** Gasto estimado del período abierto (mientras no hay liquidación).
   *
   *  Se recalcula solo cuando cambian los datos: un `computed` y no un getter
   *  porque el template lo consulta varias veces por pasada de change
   *  detection y cada cálculo recorre todo el historial de cargas. */
  readonly fuelEstimate = computed(() => {
    const vehicle = this.vehicle();
    const group = this.group();
    if (!vehicle || !group) return null;

    const estimate = estimateOpenPeriod({
      currentKm: vehicle.current_km,
      splitUnassignedAllMembers: vehicle.split_unassigned_km_all_members,
      activeUserIds: group.members.filter((m) => m.is_active).map((m) => m.user),
      trips: this.trips().map((t) => ({
        userId: t.user,
        startKm: t.start_km,
        endKm: t.end_km,
      })),
      fuelLoads: this.fuelLoads().map((f) => ({
        id: f.id,
        odometerKm: f.odometer_km,
        amount: f.amount,
        liters: f.liters,
      })),
      settlements: this.settlements().map((s) => ({
        fuelLoadId: s.fuel_load,
        periodStartKm: s.period_start_km,
        periodEndKm: s.period_end_km,
        totalAmount: s.total_amount,
      })),
    });

    // De mayor a menor: primero los que más van a gastar, igual que la
    // liquidación ordena los detalles.
    return {
      ...estimate,
      members: [...estimate.members].sort((a, b) => b.estimatedCost - a.estimatedCost),
    };
  });

  memberName(userId: number): string {
    return this.memberNames().get(userId) ?? 'Usuario';
  }

  barHeight(percentage: number): number {
    return Math.max(4, (percentage / 100) * 80);
  }
}
