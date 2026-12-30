import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, provideRouter } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { restoreTime, useArgentinaTime } from '../../../../testing/argentina-time';
import { PagosComponent } from './pagos.component';

function paramMap(params: Record<string, string>) {
  return {
    get: (name: string) => params[name] ?? null,
    has: (name: string) => name in params,
    getAll: () => [],
    keys: Object.keys(params),
  };
}

function member(user: number, user_name: string, is_active: boolean) {
  return {
    id: user,
    user,
    user_name,
    user_email: '',
    user_avatar: '',
    role: 'member',
    is_active,
    joined_at: '2026-01-01T00:00:00Z',
  };
}

function detail(user: number, user_name: string, amount_owed: number) {
  return {
    id: 100 + user,
    user,
    user_name,
    registered_km: 0,
    unassigned_km_share: 0,
    km_driven: 0,
    percentage: 0,
    amount_owed,
    paid: false,
  };
}

/** Sofía se fue del grupo; Ana entró después de la carga y registró un viaje. */
const DASHBOARD = {
  vehicle: { id: 3, name: 'Fiesta', current_km: 1100 },
  group: {
    id: 7,
    name: 'Familia',
    members: [
      member(1, 'Mariano', true),
      member(2, 'Lucía', true),
      member(3, 'Sofía', false),
      member(4, 'Ana', true),
    ],
  },
  trips: [],
  fuel_loads: [],
  settlements: [
    {
      id: 9,
      vehicle: 3,
      fuel_load: 5,
      period_start_km: 1000,
      period_end_km: 1100,
      total_amount: 10000,
      unassigned_km: 0,
      status: 'pendiente',
      status_updated_by: null,
      load_date: '2026-07-10',
      loaded_by: 1,
      loaded_by_name: 'Mariano',
      created_at: '2026-07-10T10:00:00Z',
      details: [
        detail(1, 'Mariano', 5000),
        detail(2, 'Lucía', 1000),
        detail(3, 'Sofía', 1000),
        detail(4, 'Ana', 3000),
      ],
    },
  ],
};

describe('PagosComponent (quien ya no está en el grupo)', () => {
  let http: HttpTestingController;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [PagosComponent],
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

    http = TestBed.inject(HttpTestingController);
  });

  function rowFor(fixture: { nativeElement: HTMLElement }, name: string): string {
    const rows = Array.from(fixture.nativeElement.querySelectorAll('.detail-row'));
    const row = rows.find((r) => r.querySelector('.detail-name')?.textContent?.includes(name));
    return row?.textContent ?? '';
  }

  it('marca a quien ya no está en el grupo, y a nadie más', () => {
    const fixture = TestBed.createComponent(PagosComponent);
    fixture.detectChanges();

    http.expectOne((r) => r.url.endsWith('/auth/me/')).flush({ id: 1, name: 'Mariano' });
    http.expectOne((r) => r.url.endsWith('/vehicles/3/dashboard/')).flush(DASHBOARD);
    fixture.detectChanges();

    expect(rowFor(fixture, 'Sofía')).toContain('(ya no está en el grupo)');
    for (const name of ['Mariano', 'Lucía', 'Ana']) {
      expect(rowFor(fixture, name)).not.toContain('ya no está en el grupo');
    }

    // la campana de notificaciones también pide datos
    for (const req of http.match(() => true)) {
      req.flush(req.request.url.includes('unread_count') ? { count: 0 } : []);
    }
  });
});

describe('PagosComponent (nota de partes iguales)', () => {
  let http: HttpTestingController;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [PagosComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: {
              paramMap: paramMap({ id: '3' }),
              queryParamMap: paramMap({}),
            },
          },
        },
      ],
    }).compileComponents();

    http = TestBed.inject(HttpTestingController);
  });

  /** La liquidación 9 con equal_split y los km propios indicados por persona. */
  function render(equalSplit: boolean, registeredKm: Record<number, number>): string {
    const settlement = DASHBOARD.settlements[0];
    const dashboard = {
      ...DASHBOARD,
      settlements: [
        {
          ...settlement,
          equal_split: equalSplit,
          details: settlement.details.map((d) => ({
            ...d,
            registered_km: registeredKm[d.user] ?? 0,
          })),
        },
      ],
    };
    const fixture = TestBed.createComponent(PagosComponent);
    fixture.detectChanges();
    http.expectOne((r) => r.url.endsWith('/auth/me/')).flush({ id: 1, name: 'Mariano' });
    http.expectOne((r) => r.url.endsWith('/vehicles/3/dashboard/')).flush(dashboard);
    fixture.detectChanges();
    for (const req of http.match(() => true)) {
      if (req.request.url.endsWith('/fuel-loads/5/')) {
        req.flush({
          id: 5,
          vehicle: 3,
          loaded_by: 1,
          odometer_km: 1100,
          amount: '10000.00',
          liters: null,
        });
      } else {
        req.flush(req.request.url.includes('unread_count') ? { count: 0 } : []);
      }
    }
    fixture.detectChanges();
    return (fixture.nativeElement as HTMLElement).textContent ?? '';
  }

  it('si nadie registró viajes, lo aclara', () => {
    expect(render(true, {})).toContain(
      'Nadie registró viajes en este período: se repartió en partes iguales entre todos.',
    );
  });

  it('si solo manejó alguien que no era integrante, lo aclara distinto', () => {
    const text = render(true, { 3: 30 });
    expect(text).toContain(
      'Ningún integrante registró viajes en este período: los km sin registrar se repartieron en partes iguales entre los integrantes.',
    );
    expect(text).not.toContain('Nadie registró viajes');
  });

  it('sin la marca no muestra ninguna nota', () => {
    const text = render(false, {});
    expect(text).not.toContain('partes iguales');
  });
});

describe('PagosComponent (pagos con otro monto)', () => {
  let http: HttpTestingController;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [PagosComponent],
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

    http = TestBed.inject(HttpTestingController);
  });

  function lucia(id: number, amount_owed: number, paid: boolean, paid_amount: number | null) {
    return {
      ...DASHBOARD.settlements[0],
      id,
      details: [{ ...detail(2, 'Lucía', amount_owed), paid, paid_amount }],
    };
  }

  it('el saldo suma solo lo que falta, y muestra cuánto pagó', () => {
    const dashboard = {
      ...DASHBOARD,
      settlements: [
        lucia(9, 6500, false, 5500), // faltan $1.000
        lucia(8, 4000, false, 5500), // hay que devolverle: no suma
        lucia(7, 300, false, null), // no pagó nada
        lucia(6, 1000.03, true, 1000), // pagada (dentro de la tolerancia)
      ],
    };
    const fixture = TestBed.createComponent(PagosComponent);
    fixture.detectChanges();
    http.expectOne((r) => r.url.endsWith('/auth/me/')).flush({ id: 2, name: 'Lucía' });
    http.expectOne((r) => r.url.endsWith('/vehicles/3/dashboard/')).flush(dashboard);
    fixture.detectChanges();

    expect(fixture.componentInstance.saldoAPagar()).toBe(1300);
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('Pagó $5.500 · faltan $1.000');

    for (const req of http.match(() => true)) {
      req.flush(req.request.url.includes('unread_count') ? { count: 0 } : []);
    }
  });
});

describe('PagosComponent (fecha de la carga en Argentina)', () => {
  let http: HttpTestingController;

  beforeEach(async () => {
    useArgentinaTime('2026-07-15T10:00');

    await TestBed.configureTestingModule({
      imports: [PagosComponent],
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

    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => restoreTime());

  it('muestra el día que se cargó, no el anterior', () => {
    const fixture = TestBed.createComponent(PagosComponent);
    fixture.detectChanges();
    http.expectOne((r) => r.url.endsWith('/auth/me/')).flush({ id: 1, name: 'Mariano' });
    http.expectOne((r) => r.url.endsWith('/vehicles/3/dashboard/')).flush(DASHBOARD);
    fixture.detectChanges();

    // load_date: '2026-07-10'
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text.match(/\d{2}\/\d{2}\/\d{4}/)?.[0]).toBe('10/07/2026');
  });
});
