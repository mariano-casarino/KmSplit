import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, provideRouter } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { restoreTime, useArgentinaTime } from '../../../../testing/argentina-time';
import { FuelLoadFormComponent } from './fuel-load-form.component';

function paramMap(params: Record<string, string>) {
  return {
    get: (name: string) => params[name] ?? null,
    has: (name: string) => name in params,
    getAll: () => [],
    keys: Object.keys(params),
  };
}

describe('FuelLoadFormComponent (edición de fecha)', () => {
  let http: HttpTestingController;
  const params = { edit: '5', liquidacion: '9', from: 'historial' };

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [FuelLoadFormComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: { paramMap: paramMap({ id: '3' }), queryParamMap: paramMap(params) },
            queryParamMap: { subscribe: (fn: (p: unknown) => void) => fn(paramMap(params)) },
          },
        },
      ],
    }).compileComponents();

    http = TestBed.inject(HttpTestingController);
  });

  /** Cierra las requests que dejan la campana y la lista de liquidaciones. */
  function drain(): void {
    for (const req of http.match(() => true)) {
      req.flush(req.request.url.includes('unread_count') ? { count: 0 } : []);
    }
  }

  it('el PATCH de guardar manda la fecha que se editó', () => {
    const fixture = TestBed.createComponent(FuelLoadFormComponent);
    fixture.detectChanges();

    const get = http.expectOne((r) => r.method === 'GET' && r.url.endsWith('/fuel-loads/5/'));
    get.flush({
      id: 5,
      vehicle: 3,
      loaded_by: 1,
      load_date: '2026-07-02',
      odometer_km: 1100,
      amount: '5000.00',
      liters: null,
      created_at: '2026-07-02T10:00:00Z',
    });
    fixture.detectChanges();

    // el form quedó con la fecha de la carga
    expect(fixture.componentInstance.form.controls.load_date.value).toBe('2026-07-02');

    // el usuario cambia la fecha y guarda
    fixture.componentInstance.form.controls.load_date.setValue('2026-07-05');
    fixture.componentInstance.submit();

    const patch = http.expectOne((r) => r.method === 'PATCH' && r.url.endsWith('/fuel-loads/5/'));
    expect(patch.request.body).toEqual({
      load_date: '2026-07-05',
      odometer_km: 1100,
      amount: 5000,
      liters: null,
    });
    patch.flush({ id: 5, load_date: '2026-07-05', odometer_km: 1100, amount: '5000.00' });
    fixture.detectChanges();

    drain();
  });

  it('si la fecha queda vacía no hace nada en silencio: avisa qué falta', () => {
    const fixture = TestBed.createComponent(FuelLoadFormComponent);
    fixture.detectChanges();

    http
      .expectOne((r) => r.method === 'GET' && r.url.endsWith('/fuel-loads/5/'))
      .flush({
        id: 5,
        vehicle: 3,
        loaded_by: 1,
        load_date: '2026-07-02',
        odometer_km: 1100,
        amount: '5000.00',
        liters: null,
        created_at: '2026-07-02T10:00:00Z',
      });
    fixture.detectChanges();

    fixture.componentInstance.form.controls.load_date.setValue('');
    fixture.componentInstance.submit();
    fixture.detectChanges();

    http.expectNone((r) => r.method === 'PATCH');
    expect(fixture.componentInstance.errorMessage()).toBeTruthy();
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('Elegí la fecha de la carga.');

    drain();
  });
});

describe('FuelLoadFormComponent (monto y litros)', () => {
  let http: HttpTestingController;
  const params = { edit: '5', liquidacion: '9', from: 'historial' };

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [FuelLoadFormComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: { paramMap: paramMap({ id: '3' }), queryParamMap: paramMap(params) },
            queryParamMap: { subscribe: (fn: (p: unknown) => void) => fn(paramMap(params)) },
          },
        },
      ],
    }).compileComponents();

    http = TestBed.inject(HttpTestingController);
  });

  function drain(): void {
    for (const req of http.match(() => true)) {
      req.flush(req.request.url.includes('unread_count') ? { count: 0 } : []);
    }
  }

  /** Abre la carga 5 para editar, con $5.000 y 40 litros. */
  function openLoad() {
    const fixture = TestBed.createComponent(FuelLoadFormComponent);
    fixture.detectChanges();
    http
      .expectOne((r) => r.method === 'GET' && r.url.endsWith('/fuel-loads/5/'))
      .flush({
        id: 5,
        vehicle: 3,
        loaded_by: 1,
        load_date: '2026-07-02',
        odometer_km: 1100,
        amount: '5000.00',
        liters: '40.00',
        created_at: '2026-07-02T10:00:00Z',
      });
    fixture.detectChanges();
    return fixture;
  }

  function text(fixture: ReturnType<typeof openLoad>): string {
    return (fixture.nativeElement as HTMLElement).textContent ?? '';
  }

  it('un monto en cero no se manda y dice por qué', () => {
    const fixture = openLoad();

    fixture.componentInstance.form.controls.amount.setValue(0);
    fixture.componentInstance.submit();
    fixture.detectChanges();

    http.expectNone((r) => r.method === 'PATCH');
    expect(text(fixture)).toContain('El monto tiene que ser mayor a cero.');
    expect(text(fixture)).not.toContain('Ingresá el monto.');
    drain();
  });

  it('un monto negativo tampoco se manda', () => {
    const fixture = openLoad();

    fixture.componentInstance.form.controls.amount.setValue(-5000);
    fixture.componentInstance.submit();
    fixture.detectChanges();

    http.expectNone((r) => r.method === 'PATCH');
    expect(text(fixture)).toContain('El monto tiene que ser mayor a cero.');
    drain();
  });

  it('litros en cero no se mandan; vacíos sí, porque son opcionales', () => {
    const fixture = openLoad();

    fixture.componentInstance.form.controls.liters.setValue(0);
    fixture.componentInstance.submit();
    fixture.detectChanges();

    http.expectNone((r) => r.method === 'PATCH');
    expect(text(fixture)).toContain('Los litros tienen que ser mayores a cero.');
    expect(fixture.componentInstance.errorMessage()).toContain('los litros');

    fixture.componentInstance.form.controls.liters.setValue(null);
    fixture.componentInstance.submit();

    const patch = http.expectOne((r) => r.method === 'PATCH' && r.url.endsWith('/fuel-loads/5/'));
    expect(patch.request.body.liters).toBeNull();
    patch.flush({ id: 5 });
    drain();
  });

  it('el mínimo exacto ($0,01 y 0,01 l) se manda', () => {
    const fixture = openLoad();

    fixture.componentInstance.form.controls.amount.setValue(0.01);
    fixture.componentInstance.form.controls.liters.setValue(0.01);
    fixture.componentInstance.submit();

    const patch = http.expectOne((r) => r.method === 'PATCH' && r.url.endsWith('/fuel-loads/5/'));
    expect(patch.request.body.amount).toBe(0.01);
    expect(patch.request.body.liters).toBe(0.01);
    patch.flush({ id: 5 });
    drain();
  });

  it('muestra el error de monto o de litros que manda el back', () => {
    const fixture = openLoad();

    fixture.componentInstance.submit();
    http
      .expectOne((r) => r.method === 'PATCH' && r.url.endsWith('/fuel-loads/5/'))
      .flush(
        { liters: ['Los litros tienen que ser mayores a cero.'] },
        { status: 400, statusText: 'Bad Request' },
      );
    fixture.detectChanges();

    expect(fixture.componentInstance.errorMessage()).toBe(
      'Los litros tienen que ser mayores a cero.',
    );

    fixture.componentInstance.submit();
    http
      .expectOne((r) => r.method === 'PATCH' && r.url.endsWith('/fuel-loads/5/'))
      .flush(
        { amount: ['El monto tiene que ser mayor a cero.'] },
        { status: 400, statusText: 'Bad Request' },
      );
    fixture.detectChanges();

    expect(fixture.componentInstance.errorMessage()).toBe('El monto tiene que ser mayor a cero.');
    drain();
  });

  it('un 409 muestra el mensaje del back; el error del odómetro va primero', () => {
    const fixture = openLoad();

    fixture.componentInstance.submit();
    http
      .expectOne((r) => r.method === 'PATCH' && r.url.endsWith('/fuel-loads/5/'))
      .flush(
        {
          detail:
            'No se pudo guardar porque choca con otros datos. Actualizá la pantalla y probá de nuevo.',
        },
        { status: 409, statusText: 'Conflict' },
      );
    fixture.detectChanges();
    expect(text(fixture)).toContain(
      'No se pudo guardar porque choca con otros datos. Actualizá la pantalla y probá de nuevo.',
    );

    fixture.componentInstance.submit();
    http
      .expectOne((r) => r.method === 'PATCH' && r.url.endsWith('/fuel-loads/5/'))
      .flush(
        {
          odometer_km: [
            'Se registró otra carga al mismo tiempo. Actualizá la pantalla y probá de nuevo.',
          ],
        },
        { status: 409, statusText: 'Conflict' },
      );
    fixture.detectChanges();
    expect(fixture.componentInstance.errorMessage()).toBe(
      'Se registró otra carga al mismo tiempo. Actualizá la pantalla y probá de nuevo.',
    );
    drain();
  });

  it('un 403 sigue mostrando el texto de siempre, no el detail', () => {
    const fixture = openLoad();

    fixture.componentInstance.submit();
    http
      .expectOne((r) => r.method === 'PATCH' && r.url.endsWith('/fuel-loads/5/'))
      .flush(
        { detail: 'No tiene permiso para realizar esta acción.' },
        { status: 403, statusText: 'Forbidden' },
      );
    fixture.detectChanges();

    expect(fixture.componentInstance.errorMessage()).toBe(
      'No pudimos guardar la carga. Revisá los datos.',
    );
    drain();
  });

  it('el km del odómetro abre el teclado numérico (los km son enteros)', () => {
    const fixture = openLoad();

    const input = (fixture.nativeElement as HTMLElement).querySelector('#odometer_km');
    expect(input?.getAttribute('inputmode')).toBe('numeric');
    drain();
  });
});

describe('FuelLoadFormComponent (fechas en Argentina, 22:30)', () => {
  let http: HttpTestingController;

  beforeEach(async () => {
    // A esta hora en UTC ya es 30/12.
    useArgentinaTime('2026-12-29T22:30');

    await TestBed.configureTestingModule({
      imports: [FuelLoadFormComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: { paramMap: paramMap({ id: '3' }), queryParamMap: paramMap({}) },
            queryParamMap: { subscribe: (fn: (p: unknown) => void) => fn(paramMap({})) },
          },
        },
      ],
    }).compileComponents();

    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => restoreTime());

  it('una carga nueva arranca con la fecha de hoy', () => {
    const fixture = TestBed.createComponent(FuelLoadFormComponent);
    fixture.detectChanges();

    expect(fixture.componentInstance.form.controls.load_date.value).toBe('2026-12-29');
  });

  it('la lista de liquidaciones muestra el día que se cargó, no el anterior', () => {
    const fixture = TestBed.createComponent(FuelLoadFormComponent);
    fixture.detectChanges();
    for (const req of http.match(() => true)) {
      const url = req.request.url;
      if (url.includes('/settlements/')) {
        req.flush([
          {
            id: 9,
            vehicle: 3,
            fuel_load: 5,
            period_start_km: 1000,
            period_end_km: 1100,
            total_amount: 10000,
            status: 'pendiente',
            load_date: '2026-12-20',
            loaded_by: 1,
            loaded_by_name: 'Mariano',
            created_at: '2026-12-20T10:00:00-03:00',
            details: [],
          },
        ]);
      } else {
        req.flush(url.includes('unread_count') ? { count: 0 } : []);
      }
    }
    fixture.detectChanges();

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text.match(/(\d{2}\/\d{2}) · Mariano/)?.[1]).toBe('20/12');
  });
});
