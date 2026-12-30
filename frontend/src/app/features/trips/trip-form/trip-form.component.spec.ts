import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, provideRouter, Router } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { restoreTime, useArgentinaTime } from '../../../../testing/argentina-time';
import { TripService } from '../../../core/services/trip.service';
import { VehicleService } from '../../../core/services/vehicle.service';
import { TripFormComponent } from './trip-form.component';

const TRIP = {
  id: 7,
  vehicle: 3,
  user: 1,
  user_name: 'Yo',
  trip_date: '2026-07-02',
  start_km: 1000,
  end_km: 1100,
  km_traveled: 100,
  notes: '',
  created_at: '2026-07-02T10:00:00Z',
};

const VEHICLE = {
  id: 3,
  name: 'Gol',
  current_km: 1100,
  year: 2020,
  color: 'blanco',
  active: true,
};

function paramMap(params: Record<string, string>) {
  return {
    get: (name: string) => params[name] ?? null,
    has: (name: string) => name in params,
    getAll: () => [],
    keys: Object.keys(params),
  };
}

describe('TripFormComponent (confirmación del cambio)', () => {
  let http: HttpTestingController;
  let router: Router;
  let params: Record<string, string>;

  beforeEach(async () => {
    params = { tripId: '7', returnTo: 'full' };

    await TestBed.configureTestingModule({
      imports: [TripFormComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: {
              paramMap: paramMap({ id: '3' }),
              get queryParamMap() {
                return paramMap(params);
              },
            },
          },
        },
      ],
    }).compileComponents();

    http = TestBed.inject(HttpTestingController);
    router = TestBed.inject(Router);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Cierra el contexto inicial (yo, vehículo, viajes) y la campana. */
  function loadContext(): void {
    for (const req of http.match(() => true)) {
      const url = req.request.url;
      if (url.includes('/auth/me/')) {
        req.flush({ id: 1, name: 'Yo', email: 'yo@test.com', is_admin: false });
      } else if (url.includes('/vehicles/')) {
        req.flush(VEHICLE);
      } else if (url.includes('/trips/')) {
        req.flush([TRIP]);
      } else {
        req.flush({ count: 0 });
      }
    }
  }

  it('tras editar un viaje el botón se pone verde 1s y recién ahí vuelve al historial', () => {
    const fixture = TestBed.createComponent(TripFormComponent);
    fixture.detectChanges();
    loadContext();
    fixture.detectChanges();

    const vm = fixture.componentInstance;
    expect(vm.editingTripId()).toBe(7);
    expect(fixture.nativeElement.textContent).toContain('Confirmar cambio');

    vi.useFakeTimers();
    const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);

    vm.form.controls.trip_date.setValue('2026-07-05');
    vm.submit();

    const patch = http.expectOne((r) => r.method === 'PATCH' && r.url.endsWith('/trips/7/'));
    expect(patch.request.body).toEqual({
      trip_date: '2026-07-05',
      start_km: 1000,
      end_km: 1100,
    });
    patch.flush({ ...TRIP, trip_date: '2026-07-05' });
    fixture.detectChanges();

    // el botón confirma el cambio y todavía no se volvió
    expect(vm.saveSuccess()).toBe(true);
    const button = (fixture.nativeElement as HTMLElement).querySelector('button[type="submit"]');
    expect(button?.textContent).toContain('Cambio guardado');
    expect(button?.classList).toContain('btn-success');
    expect(navigate).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1000);
    expect(navigate).toHaveBeenCalledWith(['/vehiculo', 3, 'historial']);
  });

  it('al registrar un viaje nuevo no frena: vuelve enseguida', () => {
    params = {};
    const fixture = TestBed.createComponent(TripFormComponent);
    fixture.detectChanges();
    loadContext();
    fixture.detectChanges();

    const vm = fixture.componentInstance;
    expect(vm.editingTripId()).toBeNull();

    vi.useFakeTimers();
    const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);

    // km final con solo los dígitos que cambiaron
    vm.form.controls.start_km.setValue(1000);
    vm.form.controls.end_km.setValue('100');

    vm.submit();

    const post = http.expectOne((r) => r.method === 'POST' && r.url.endsWith('/trips/'));
    post.flush(TRIP);
    fixture.detectChanges();

    expect(vm.saveSuccess()).toBe(false);
    expect(navigate).toHaveBeenCalled();
  });

  it('en modo edición se puede eliminar el viaje tras confirmar el aviso', () => {
    const fixture = TestBed.createComponent(TripFormComponent);
    fixture.detectChanges();
    loadContext();
    fixture.detectChanges();

    const vm = fixture.componentInstance;
    const el = fixture.nativeElement as HTMLElement;
    const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);

    // el aviso describe el registro real (usuario, fecha, rango y total)
    vm.confirmDelete();
    fixture.detectChanges();
    expect(vm.deleteDialog()).toBe(true);
    const message = vm.confirmDeleteMessage();
    expect(message).toContain('Yo');
    expect(message).toContain('02/07/2026');
    expect(message).toContain('1.000');
    expect(message).toContain('1.100');
    expect(message).toContain('100 km de total');
    expect(el.textContent).toContain('Sí, eliminar');

    // cancelar no borra nada
    vm.cancelDelete();
    fixture.detectChanges();
    expect(vm.deleteDialog()).toBe(false);
    expect(http.match((r) => r.method === 'DELETE')).toEqual([]);

    // confirmar: DELETE y vuelve a la pantalla anterior
    vm.confirmDelete();
    vm.doDelete();
    const del = http.expectOne((r) => r.method === 'DELETE' && r.url.endsWith('/trips/7/'));
    del.flush(null, { status: 204, statusText: 'No Content' });
    fixture.detectChanges();

    expect(vm.deleteDialog()).toBe(false);
    expect(navigate).toHaveBeenCalledWith(['/vehiculo', 3, 'historial']);
  });

  /** Abre un viaje nuevo, lo manda y responde con `status` y `body`. */
  function submitNewTripAndFail(status: number, body: object) {
    params = {};
    const fixture = TestBed.createComponent(TripFormComponent);
    fixture.detectChanges();
    loadContext();
    fixture.detectChanges();

    const vm = fixture.componentInstance;
    vm.form.controls.start_km.setValue(1000);
    vm.form.controls.end_km.setValue('100');
    vm.submit();
    http
      .expectOne((r) => r.method === 'POST' && r.url.endsWith('/trips/'))
      .flush(body, { status, statusText: 'Error' });
    fixture.detectChanges();
    return fixture;
  }

  it('un 409 muestra el mensaje del back', () => {
    const fixture = submitNewTripAndFail(409, {
      detail:
        'No se pudo guardar porque choca con otros datos. Actualizá la pantalla y probá de nuevo.',
    });

    expect(fixture.nativeElement.textContent).toContain(
      'No se pudo guardar porque choca con otros datos. Actualizá la pantalla y probá de nuevo.',
    );
  });

  it('un 409 por km superpuestos muestra ese mensaje', () => {
    const fixture = submitNewTripAndFail(409, {
      non_field_errors: [
        'Los km se superponen con otro viaje de este vehículo. Actualizá el historial y probá de nuevo.',
      ],
    });

    expect(fixture.componentInstance.errorMessage()).toBe(
      'Los km se superponen con otro viaje de este vehículo. Actualizá el historial y probá de nuevo.',
    );
  });

  it('un 403 sigue mostrando el texto de siempre, no el detail', () => {
    const fixture = submitNewTripAndFail(403, {
      detail: 'No tiene permiso para realizar esta acción.',
    });

    expect(fixture.componentInstance.errorMessage()).toBe(
      'No pudimos guardar el viaje. Revisá los datos. Si el error persiste, puede ser que no tengas permiso para editar este viaje.',
    );
  });
});

describe('TripFormComponent: km inicial al día con otro dispositivo cargando viajes', () => {
  let http: HttpTestingController;
  let params: Record<string, string>;

  /** Viaje que otro integrante registró desde otro dispositivo. */
  const OTHER_TRIP = { ...TRIP, id: 8, user: 2, start_km: 1100, end_km: 1180, km_traveled: 80 };

  beforeEach(async () => {
    params = {};
    await TestBed.configureTestingModule({
      imports: [TripFormComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: {
              paramMap: paramMap({ id: '3' }),
              get queryParamMap() {
                return paramMap(params);
              },
            },
          },
        },
      ],
    }).compileComponents();
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => vi.restoreAllMocks());

  /** Responde todo lo pendiente; los viajes del vehículo son `trips`. */
  function respond(trips: object[]): void {
    for (const req of http.match(() => true)) {
      const url = req.request.url;
      if (url.includes('/auth/me/')) {
        req.flush({ id: 1, name: 'Yo', email: 'yo@test.com', is_admin: false });
      } else if (url.includes('/vehicles/')) {
        req.flush(VEHICLE);
      } else if (url.includes('/trips/')) {
        req.flush(trips);
      } else {
        req.flush({ count: 0 });
      }
    }
  }

  function open() {
    const fixture = TestBed.createComponent(TripFormComponent);
    fixture.detectChanges();
    respond([TRIP]);
    fixture.detectChanges();
    return fixture;
  }

  function comeBackToForeground(): void {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
  }

  it('al entrar pide el vehículo y los viajes al servidor aunque estén en caché', () => {
    // esta pantalla ya se abrió hace unos segundos: quedó todo en caché
    TestBed.inject(VehicleService).get(3).subscribe();
    http.expectOne((r) => r.url.endsWith('/vehicles/3/')).flush(VEHICLE);
    TestBed.inject(TripService).listByVehicle(3).subscribe();
    http.expectOne((r) => r.url.endsWith('/trips/')).flush([TRIP]);

    const fixture = TestBed.createComponent(TripFormComponent);
    fixture.detectChanges();
    http.expectOne((r) => r.method === 'GET' && r.url.endsWith('/vehicles/3/')).flush(VEHICLE);
    http
      .expectOne((r) => r.method === 'GET' && r.url.endsWith('/trips/'))
      .flush([TRIP, OTHER_TRIP]);
    respond([]);

    expect(fixture.componentInstance.form.controls.start_km.value).toBe(1180);
  });

  it('al volver a primer plano actualiza el km inicial', () => {
    const vm = open().componentInstance;
    expect(vm.form.controls.start_km.value).toBe(1100);

    comeBackToForeground();
    respond([TRIP, OTHER_TRIP]);

    expect(vm.form.controls.start_km.value).toBe(1180);
  });

  it('si el km inicial se cambió a mano, el refresco no lo pisa', () => {
    const vm = open().componentInstance;
    vm.form.controls.start_km.setValue(1050);

    comeBackToForeground();
    respond([TRIP, OTHER_TRIP]);

    expect(vm.form.controls.start_km.value).toBe(1050);
  });

  it('editando un viaje, el refresco no toca su km inicial', () => {
    params = { tripId: '7', returnTo: 'full' };
    const vm = open().componentInstance;
    expect(vm.form.controls.start_km.value).toBe(1000);

    comeBackToForeground();
    respond([TRIP, OTHER_TRIP]);

    expect(vm.form.controls.start_km.value).toBe(1000);
  });

  it('en segundo plano no pide nada', () => {
    open();

    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));

    expect(http.match((r) => r.url.includes('/vehicles/') || r.url.includes('/trips/'))).toEqual(
      [],
    );
  });

  it.each([
    [
      400,
      {
        non_field_errors: [
          'Los km se superponen con un viaje de Sofía(1100-1180 km). Revisá el historial.',
        ],
      },
    ],
    [
      409,
      {
        non_field_errors: [
          'Los km se superponen con otro viaje de este vehículo. Actualizá el historial y probá de nuevo.',
        ],
      },
    ],
  ])('un %i al guardar actualiza el km inicial y deja el mensaje', (status, body) => {
    const fixture = open();
    const vm = fixture.componentInstance;
    vm.form.controls.end_km.setValue('150');

    vm.submit();
    http
      .expectOne((r) => r.method === 'POST' && r.url.endsWith('/trips/'))
      .flush(body, { status, statusText: 'Error' });
    respond([TRIP, OTHER_TRIP]);
    fixture.detectChanges();

    expect(vm.form.controls.start_km.value).toBe(1180);
    expect(vm.errorMessage()).toBe(body.non_field_errors[0]);
  });

  it('el km inicial y el final abren el teclado numérico', () => {
    const el = open().nativeElement as HTMLElement;

    expect(el.querySelector('#start_km')?.getAttribute('inputmode')).toBe('numeric');
    expect(el.querySelector('#end_km')?.getAttribute('inputmode')).toBe('numeric');
  });
});

describe('TripFormComponent (fecha de hoy en Argentina, 22:30)', () => {
  beforeEach(async () => {
    // A esta hora en UTC ya es 30/12.
    useArgentinaTime('2026-12-29T22:30');

    await TestBed.configureTestingModule({
      imports: [TripFormComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: { paramMap: paramMap({ id: '3' }), queryParamMap: paramMap({}) },
          },
        },
      ],
    }).compileComponents();
  });

  afterEach(() => restoreTime());

  it('un viaje nuevo arranca con la fecha de hoy', () => {
    const fixture = TestBed.createComponent(TripFormComponent);
    fixture.detectChanges();

    expect(fixture.componentInstance.form.controls.trip_date.value).toBe('2026-12-29');
  });
});
