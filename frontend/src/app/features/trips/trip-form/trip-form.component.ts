import { CommonModule } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  OnInit,
  inject,
  signal,
} from '@angular/core';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { catchError, forkJoin, of } from 'rxjs';

import { Trip } from '../../../core/models/trip.model';
import { AuthService } from '../../../core/services/auth.service';
import { TripService } from '../../../core/services/trip.service';
import { VehicleService } from '../../../core/services/vehicle.service';
import { formatKm } from '../../../core/utils/format-args';
import { BottomNavComponent } from '../../../shared/bottom-nav/bottom-nav.component';
import { ConfirmDialogComponent } from '../../../shared/confirm-dialog/confirm-dialog.component';
import { NotificationsBellComponent } from '../../../shared/notifications-bell/notifications-bell.component';
import { ArgNumberPipe } from '../../../shared/pipes/arg-number.pipe';
import { BackButtonComponent } from '../../../shared/back-button/back-button.component';

/**
 * Toma solo los dígitos que cambiaron respecto al km inicial.
 * Ej: km inicial 123450, se ponen "460" -> 123460
 */
function calcularKmFinal(kmInicial: number, digitos: string): number {
  const trimmed = digitos.trim();
  if (!/^\d+$/.test(trimmed) || trimmed.length === 0) return NaN;
  const cantidadDigitos = trimmed.length;
  const modulo = Math.pow(10, cantidadDigitos);
  const base = Math.floor(kmInicial / modulo) * modulo;
  let candidato = base + parseInt(trimmed, 10);
  if (candidato < kmInicial) {
    candidato += modulo;
  }
  return candidato;
}

/** El último viaje del usuario (por fecha y, en el mismo día, el más nuevo). */
function latestTripOf(trips: Trip[], userId: number | undefined): Trip | null {
  if (!userId) return null;
  const own = trips
    .filter((t) => t.user === userId)
    .sort((a, b) =>
      a.trip_date === b.trip_date ? b.id - a.id : a.trip_date < b.trip_date ? 1 : -1,
    );
  return own[0] ?? null;
}

@Component({
  selector: 'app-trip-form',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    CommonModule,
    ReactiveFormsModule,
    RouterLink,
    BottomNavComponent,
    NotificationsBellComponent,
    ArgNumberPipe,
    BackButtonComponent,
    ConfirmDialogComponent,
  ],
  templateUrl: './trip-form.component.html',
  styleUrl: './trip-form.component.scss',
})
export class TripFormComponent implements OnInit {
  private fb = inject(FormBuilder);
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  private tripService = inject(TripService);
  private vehicleService = inject(VehicleService);
  private auth = inject(AuthService);
  private destroyRef = inject(DestroyRef);

  vehicleId = Number(this.route.snapshot.paramMap.get('id'));
  returnTo = this.route.snapshot.queryParamMap.get('returnTo');

  /** Pantalla exacta desde la que se abre el perfil, para que su botón de
   *  atrás devuelva al form de viaje y no a la lista de vehículos. */
  profileBack = `/vehiculo/${this.vehicleId}/viaje`;

  /** Km inicial por defecto para un registro nuevo (último km registrado). */
  private defaultStartKm = 0;
  /** Máximo km registrado en el vehículo, independiente de huecos que se estén llenando. */
  private maxRegisteredKm = 0;
  /** Viene desde "Km sin registrar": el km inicial es el del hueco y el
   *  refresco no lo toca. */
  private fillingGap = false;

  loading = signal(false);
  loadingContext = signal(true);
  errorMessage = signal<string | null>(null);
  /** Confirmación visual del guardado en modo edición: el botón se pone verde
   *  durante 1s y recién ahí volvemos a la pantalla desde la que se editaba. */
  saveSuccess = signal(false);

  userName = signal('');
  editingTripId = signal<number | null>(null);
  lastOwnTrip = signal<Trip | null>(null);

  /** El viaje que se está editando (para armar el aviso de borrado y para
   *  eliminarlo). Se setea en applyTripToForm y se limpia al salir del modo. */
  private editingTrip = signal<Trip | null>(null);

  /** Diálogo de confirmación para eliminar el viaje en edición: la baja es
   *  definitiva, así que pide un tap extra con el mismo diálogo del resto. */
  deleteDialog = signal(false);
  deleting = signal(false);

  form = this.fb.nonNullable.group({
    trip_date: [this.today(), Validators.required],
    start_km: [0, [Validators.required, Validators.min(0)]],
    end_km: ['', [Validators.required, Validators.pattern(/^\d+$/)]],
  });

  editingTripUserName = signal<string | null>(null);

  ngOnInit(): void {
    // si venimos desde el historial a editar un viaje puntual (propio o
    // ajeno, según permisos), viene marcado en la URL: ?tripId=123
    const tripIdToEdit = this.route.snapshot.queryParamMap.get('tripId');

    // desde un "Km sin registrar" del historial: ?kmInicio= & kmFin= abre el form
    // con el km inicial y final del hueco ya prefijados para cargarlo más rápido
    const kmInicioRaw = this.route.snapshot.queryParamMap.get('kmInicio');
    const kmInicio = kmInicioRaw === null ? NaN : Number(kmInicioRaw);
    const gapStartKm = Number.isFinite(kmInicio) && kmInicio >= 0 ? kmInicio : null;

    const kmFinRaw = this.route.snapshot.queryParamMap.get('kmFin');
    const kmFin = kmFinRaw === null ? NaN : Number(kmFinRaw);
    const gapEndKm = Number.isFinite(kmFin) && kmFin >= 0 ? kmFin : null;

    // Velocidad: usuario, vehículo y viajes son independientes -> paralelo.
    // fetchMe es resiliente: si falla, el formulario igual se arma (solo se
    // pierde el nombre del usuario logueado por defecto).
    // Vehículo y viajes salen siempre del servidor: otro integrante pudo
    // registrar un viaje o una carga desde otro dispositivo, y con la caché
    // (60 s) el km inicial quedaba viejo y el guardado chocaba.
    forkJoin({
      user: this.auth.fetchMe().pipe(catchError(() => of(null))),
      vehicle: this.vehicleService.get(this.vehicleId, { fresh: true }),
      trips: this.tripService.listByVehicle(this.vehicleId, { fresh: true }),
    }).subscribe({
      next: ({ user, vehicle, trips }) => {
        if (user) this.userName.set(user.name);

        this.maxRegisteredKm = trips.reduce(
          (maxKm, t) => Math.max(maxKm, t.end_km),
          vehicle.current_km,
        );
        // Si viene desde "Km sin registrar", es la excepción: hay que rellenar ese hueco.
        // end_km es un atajo (últimos dígitos): debe calcular al km final del hueco (gapEndKm),
        // no al tamaño del hueco (diff). Usamos los últimos 3 dígitos de gapEndKm.
        if (gapStartKm !== null && gapEndKm !== null && gapEndKm > gapStartKm) {
          this.fillingGap = true;
          this.defaultStartKm = gapStartKm;
          this.form.patchValue({
            start_km: this.defaultStartKm,
            end_km: String(gapEndKm % 1000).padStart(3, '0'),
          });
        } else {
          // Registro normal: SIEMPRE el mayor km final registrado
          this.defaultStartKm = this.maxRegisteredKm;
          this.form.patchValue({ start_km: this.defaultStartKm });
        }

        this.lastOwnTrip.set(latestTripOf(trips, user?.id));

        if (tripIdToEdit) {
          const trip = trips.find((t) => t.id === Number(tripIdToEdit));
          if (trip) {
            this.applyTripToForm(trip);
            // Si el viaje es de otro usuario, traer su nombre
            if (user && trip.user !== user.id) {
              this.auth.getUserById(trip.user).subscribe({
                next: (u) => this.editingTripUserName.set(u.name),
              });
            }
          }
        }

        this.loadingContext.set(false);
      },
      error: () => this.loadingContext.set(false),
    });

    this.refreshWhenBackInForeground();
  }

  /** Al volver a la app (otra pestaña, otra app, pantalla bloqueada) el km
   *  pudo cambiar desde otro dispositivo. Sin polling: solo en ese momento. */
  private refreshWhenBackInForeground(): void {
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') this.refreshStartKm();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    this.destroyRef.onDestroy(() =>
      document.removeEventListener('visibilitychange', onVisibilityChange),
    );
  }

  /** Vuelve a pedir el vehículo y sus viajes al servidor y recalcula el km
   *  inicial por defecto. Solo lo cambia en un registro nuevo y si sigue
   *  siendo el que puso la app: no pisa un km escrito a mano, el de un viaje
   *  que se edita ni el de un hueco que se está llenando. */
  private refreshStartKm(): void {
    if (this.loadingContext()) return;
    forkJoin({
      vehicle: this.vehicleService.get(this.vehicleId, { fresh: true }),
      trips: this.tripService.listByVehicle(this.vehicleId, { fresh: true }),
    }).subscribe({
      next: ({ vehicle, trips }) => {
        this.maxRegisteredKm = trips.reduce(
          (maxKm, t) => Math.max(maxKm, t.end_km),
          vehicle.current_km,
        );
        if (!this.fillingGap) {
          const previousDefault = this.defaultStartKm;
          this.defaultStartKm = this.maxRegisteredKm;
          const startKm = this.form.controls.start_km;
          if (!this.editingTripId() && startKm.value === previousDefault) {
            startKm.setValue(this.defaultStartKm);
          }
        }
        this.lastOwnTrip.set(latestTripOf(trips, this.auth.getCurrentUser()?.id));
      },
      // sin conexión queda lo que había; el próximo regreso lo reintenta
      error: () => undefined,
    });
  }

  get computedEndKm(): number | null {
    const startKm = this.form.controls.start_km.value;
    const raw = this.form.controls.end_km.value;
    if (!raw || !/^\d+$/.test(raw)) return null;
    const result = calcularKmFinal(startKm, raw);
    return Number.isNaN(result) ? null : result;
  }

  get kmTraveled(): number | null {
    const end = this.computedEndKm;
    const start = this.form.controls.start_km.value;
    if (end === null) return null;
    const traveled = end - start;
    return traveled > 0 ? traveled : null;
  }

  toggleShortcut(): void {
    // Ya no se usa, mantenido por compatibilidad
  }

  goBack(): void {
    const rt = this.returnTo;
    if (rt === 'viaje') {
      // Ya estamos en la pantalla de viaje; no hay URL distinta a la que
      // navegar (la navegación a la misma ruta se ignora). Solo salimos
      // del modo edición y reseteamos el formulario a registro nuevo.
      this.exitEditMode();
      return;
    }
    if (rt === 'week') {
      this.router.navigate(['/vehiculo', this.vehicleId, 'historial', 'semana']);
    } else if (rt === 'full') {
      this.router.navigate(['/vehiculo', this.vehicleId, 'historial']);
    } else if (rt === 'resumen') {
      this.router.navigate(['/vehiculo', this.vehicleId, 'resumen']);
    } else {
      this.router.navigate(['/vehiculo', this.vehicleId]);
    }
  }

  private exitEditMode(): void {
    if (!this.editingTripId()) return;
    this.returnTo = null;
    this.editingTripId.set(null);
    this.editingTrip.set(null);
    this.editingTripUserName.set(null);
    this.deleteDialog.set(false);
    this.deleting.set(false);
    this.errorMessage.set(null);
    this.saveSuccess.set(false);
    this.form.reset({
      trip_date: this.today(),
      start_km: this.defaultStartKm,
      end_km: '',
    });
  }

  /** Al confirmar un cambio desde la pantalla de viaje, vuelve a pedir los
   *  viajes al backend para que la tarjeta "Tu último registro" y el km
   *  inicial por defecto reflejen el viaje recién editado. */
  private reloadContext(): void {
    this.tripService.listByVehicle(this.vehicleId).subscribe({
      next: (trips) => {
        this.maxRegisteredKm = trips.reduce(
          (maxKm, t) => Math.max(maxKm, t.end_km),
          this.maxRegisteredKm,
        );
        this.defaultStartKm = this.maxRegisteredKm;

        this.lastOwnTrip.set(latestTripOf(trips, this.auth.getCurrentUser()?.id));
        this.exitEditMode();
      },
      error: () => this.exitEditMode(),
    });
  }

  editLastTrip(): void {
    const trip = this.lastOwnTrip();
    if (!trip) return;
    this.returnTo = 'viaje';
    this.applyTripToForm(trip);
  }

  private applyTripToForm(trip: Trip): void {
    this.editingTripId.set(trip.id);
    this.editingTrip.set(trip);
    this.saveSuccess.set(false);
    this.form.patchValue({
      trip_date: trip.trip_date,
      start_km: trip.start_km,
      end_km: String(trip.end_km % 1000).padStart(3, '0'),
    });
  }

  /** Abre el diálogo que advierte que borrar el viaje es definitivo. */
  confirmDelete(): void {
    if (!this.editingTrip()) return;
    this.deleteDialog.set(true);
  }

  /** Mensaje del diálogo (texto plano: el componente compartido no renderiza
   *  HTML). Muestra el registro REAL que se va a borrar, aunque el usuario
   *  haya tocado los campos sin guardar. */
  confirmDeleteMessage(): string {
    const trip = this.editingTrip();
    if (!trip) return '';
    const name = this.editingTripUserName() ?? (this.userName() || 'un integrante');
    const [year, month, day] = trip.trip_date.split('-');
    return (
      `¿Estás seguro que querés eliminar el registro de ${name} del ` +
      `${day}/${month}/${year}, de ${formatKm(trip.start_km)} a ` +
      `${formatKm(trip.end_km)} km con ${formatKm(trip.km_traveled)} km de total?`
    );
  }

  cancelDelete(): void {
    this.deleteDialog.set(false);
  }

  doDelete(): void {
    const trip = this.editingTrip();
    if (!trip) return;
    this.deleting.set(true);
    this.errorMessage.set(null);
    this.tripService.delete(trip.id).subscribe({
      next: () => {
        this.deleting.set(false);
        this.deleteDialog.set(false);
        // el viaje sale del resumen/historial y de la lista cacheada de esta pantalla
        this.vehicleService.invalidate(this.vehicleId);
        this.tripService.invalidateVehicle(this.vehicleId);
        if (this.returnTo === 'viaje') {
          // estaba editando desde esta misma pantalla: se queda y vuelve a
          // registro nuevo, con el contexto recargado
          this.reloadContext();
        } else {
          this.goBack();
        }
      },
      error: (err) => {
        this.deleting.set(false);
        this.deleteDialog.set(false);
        this.errorMessage.set(
          err?.error?.detail ??
            'No pudimos eliminar el viaje. Quizás no tengas permiso para borrar este registro.',
        );
      },
    });
  }

  submit(): void {
    const startKm = this.form.controls.start_km.value;
    const endKm = this.computedEndKm;
    const tripDate = this.form.controls.trip_date.value;

    if (this.form.controls.start_km.invalid || !endKm || !tripDate) {
      this.form.markAllAsTouched();
      this.errorMessage.set('Completá la fecha, el km inicial y el km final.');
      return;
    }

    if (endKm <= startKm) {
      this.errorMessage.set('El km final tiene que ser mayor al km inicial.');
      return;
    }

    this.loading.set(true);
    this.errorMessage.set(null);

    const payload = { trip_date: tripDate, start_km: startKm, end_km: endKm };
    const editingId = this.editingTripId();

    const request$ = editingId
      ? this.tripService.update(editingId, payload)
      : this.tripService.create({ vehicle: this.vehicleId, ...payload });

    request$.subscribe({
      next: () => {
        this.loading.set(false);
        // el viaje cambió -> el dashboard cacheado (resumen/historial) y la
        // lista de viajes cacheada (esta misma pantalla) quedan viejos
        this.vehicleService.invalidate(this.vehicleId);
        this.tripService.invalidateVehicle(this.vehicleId);
        if (!editingId) {
          this.leaveAfterSave();
          return;
        }
        // confirmación de 1s (botón verde) y recién después volvemos
        this.saveSuccess.set(true);
        setTimeout(() => this.leaveAfterSave(), 1000);
      },
      error: (err) => {
        this.loading.set(false);
        this.errorMessage.set(
          err.error?.non_field_errors?.[0] ??
            err.error?.end_km?.[0] ??
            // 409: el back explica el choque (M-07); el 403 sigue con el texto de abajo
            (err.status === 409 ? err.error?.detail : null) ??
            'No pudimos guardar el viaje. Revisá los datos. Si el error persiste, puede ser que no tengas permiso para editar este viaje.',
        );
        // km superpuestos: el 400 de la validación o el 409 si otro guardó al
        // mismo tiempo. El km inicial que se veía puede estar viejo.
        if (err.status === 400 || err.status === 409) this.refreshStartKm();
      },
    });
  }

  /** Vuelve a la pantalla desde la que se estaba editando el registro. */
  private leaveAfterSave(): void {
    if (this.returnTo === 'viaje') {
      this.reloadContext();
    } else {
      this.goBack();
    }
  }

  private today(): string {
    return new Date().toISOString().slice(0, 10);
  }
}
