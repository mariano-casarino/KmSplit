import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { restoreTime, useArgentinaTime } from '../../../testing/argentina-time';
import { SummaryComponent } from './summary.component';

function paramMap(params: Record<string, string>) {
  return {
    get: (name: string) => params[name] ?? null,
    has: (name: string) => name in params,
    getAll: () => [],
    keys: Object.keys(params),
  };
}

const MEMBERS = [
  {
    id: 1,
    user: 1,
    user_name: 'Marian',
    user_email: '',
    user_avatar: '',
    role: 'owner',
    is_active: true,
    joined_at: '',
  },
  {
    id: 2,
    user: 2,
    user_name: 'Sofía',
    user_email: '',
    user_avatar: '',
    role: 'member',
    is_active: true,
    joined_at: '',
  },
];

const VEHICLE = {
  id: 3,
  group: 1,
  name: 'Gol',
  fuel_type: 'nafta',
  photo_url: '',
  // último checkpoint = odómetro de la última carga
  current_km: 95_961,
  split_unassigned_km_all_members: false,
  created_at: '2026-01-01T00:00:00Z',
};

/** Escenario del bug: una carga en 95.931 corta un viaje que va de 95.905 a
 *  95.954. El hueco real del período [95.931, 95.961] es de 7 km
 *  (95.954 → 95.961), no de 30 km desde el inicio del período. */
const DASHBOARD = {
  vehicle: VEHICLE,
  group: {
    id: 1,
    name: 'Familia',
    avatar_url: '',
    invite_code: 'ABC123',
    created_by: 1,
    created_at: '2026-01-01T00:00:00Z',
    members: MEMBERS,
  },
  trips: [
    {
      id: 1,
      vehicle: 3,
      user: 2,
      settlement: null,
      trip_date: '2026-12-02',
      start_km: 95_905,
      end_km: 95_954,
      km_traveled: 49,
      edited_by: null,
      created_at: '',
      updated_at: '',
    },
    {
      id: 2,
      vehicle: 3,
      user: 1,
      settlement: null,
      trip_date: '2026-12-03',
      start_km: 95_961,
      end_km: 95_974,
      km_traveled: 13,
      edited_by: null,
      created_at: '',
      updated_at: '',
    },
    {
      id: 3,
      vehicle: 3,
      user: 2,
      settlement: null,
      trip_date: '2026-12-05',
      start_km: 95_974,
      end_km: 96_028,
      km_traveled: 54,
      edited_by: null,
      created_at: '',
      updated_at: '',
    },
    {
      id: 4,
      vehicle: 3,
      user: 1,
      settlement: null,
      trip_date: '2026-12-06',
      start_km: 96_028,
      end_km: 96_066,
      km_traveled: 38,
      edited_by: null,
      created_at: '',
      updated_at: '',
    },
  ],
  fuel_loads: [
    {
      id: 9,
      vehicle: 3,
      loaded_by: 2,
      load_date: '2026-12-02',
      odometer_km: 95_931,
      amount: 80008,
      liters: null,
      created_at: '',
    },
  ],
  settlements: [
    {
      id: 2,
      vehicle: 3,
      fuel_load: 9,
      period_start_km: 95_931,
      period_end_km: 95_961,
      total_amount: 80008,
      unassigned_km: 7,
      status: 'pendiente',
      status_updated_by: null,
      load_date: '2026-12-02',
      loaded_by: 2,
      loaded_by_name: 'Sofía',
      created_at: '',
      details: [],
    },
  ],
};

describe('SummaryComponent (km sin registrar en los últimos 7 días)', () => {
  let http: HttpTestingController;

  beforeEach(async () => {
    // Los viajes del escenario tienen fecha fija (2 al 6/12/2026) y el resumen
    // filtra "últimos 7 días" contra el reloj: sin fijar la fecha, el test
    // empieza a fallar solo a la semana. Se simula solo Date, no los timers.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-07T12:00:00'));

    await TestBed.configureTestingModule({
      imports: [SummaryComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: { paramMap: paramMap({ id: '3' }), queryParamMap: paramMap({}) },
            queryParamMap: of(paramMap({})),
          },
        },
      ],
    }).compileComponents();

    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function load(): ReturnType<typeof TestBed.createComponent<SummaryComponent>> {
    const fixture = TestBed.createComponent(SummaryComponent);
    fixture.detectChanges();

    for (const req of http.match(() => true)) {
      const url = req.request.url;
      if (url.includes('/auth/me/')) {
        req.flush({ id: 1, name: 'Marian', email: 'a@b.c', is_admin: false });
      } else if (url.includes('/dashboard/')) {
        req.flush(DASHBOARD);
      } else {
        req.flush({ count: 0 });
      }
    }

    fixture.detectChanges();
    return fixture;
  }

  it('muestra solo el hueco real cuando un viaje cruza una carga', () => {
    const fixture = load();
    const rows = fixture.componentInstance.recordRows();

    const gapIndex = rows.findIndex((row) => row.kind === 'gap');
    expect(gapIndex).toBeGreaterThan(0);

    const gapRow = rows[gapIndex];
    if (gapRow.kind !== 'gap') throw new Error('se esperaba una banda');
    expect(gapRow.gap).toMatchObject({
      gapStartKm: 95_954,
      gapEndKm: 95_961,
      gapSize: 7,
    });

    // El falso hueco de 30 km desde el inicio del período ya no aparece.
    expect(rows.some((row) => row.kind === 'gap' && row.gap.gapStartKm === 95_931)).toBe(false);

    // La banda va justo después del viaje que arranca en 95.961.
    const before = rows[gapIndex - 1];
    if (before.kind !== 'record') throw new Error('se esperaba un registro');
    expect(before.record.id).toBe('trip-2');

    // Lo que ve el usuario: la banda con el rango real (7 km), no 30.
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('95.954');
    expect(text).toContain('95.961');
    expect(text).toContain('7 km sin registrar');
    expect(text).not.toContain('30 km sin registrar');
  });

  it('estima el gasto del período abierto por integrante', () => {
    const fixture = load();
    const estimate = fixture.componentInstance.fuelEstimate();
    if (!estimate) throw new Error('se esperaba una estimación');

    // Período abierto: 95.961 (última carga) → 96.066 (último viaje) = 105 km.
    expect(estimate.periodStartKm).toBe(95_961);
    expect(estimate.periodKm).toBe(105);
    expect(estimate.unassignedKm).toBe(0);

    // Sin litros en la carga: cae a $/km histórico (80.008 / 30 km).
    expect(estimate.kmPerLiter).toBeNull();
    expect(estimate.hasModel).toBe(true);

    // Sofía (54 km) gastó más que Marian (13 + 38 = 51 km).
    expect(estimate.members.map((m) => m.userId)).toEqual([2, 1]);
    expect(estimate.members[0].estimatedCost).toBeCloseTo(144_014.4, 1);
    expect(estimate.members[1].estimatedCost).toBeCloseTo(136_013.6, 1);
    expect(estimate.totalCost).toBeCloseTo(280_028, 0);

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('Gasto estimado del período');
    expect(text).toContain('Desde la última carga en 95.961 km');
    expect(text).toContain('$280.028');
  });
});

describe('SummaryComponent (últimos 7 días en Argentina, 22:30)', () => {
  let http: HttpTestingController;

  beforeEach(async () => {
    // El viaje más viejo del escenario es del 2/12: hace justo 7 días.
    // A esta hora en UTC ya es 10/12.
    useArgentinaTime('2026-12-09T22:30');

    await TestBed.configureTestingModule({
      imports: [SummaryComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: { paramMap: paramMap({ id: '3' }), queryParamMap: paramMap({}) },
            queryParamMap: of(paramMap({})),
          },
        },
      ],
    }).compileComponents();

    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => restoreTime());

  function load(): SummaryComponent {
    const fixture = TestBed.createComponent(SummaryComponent);
    fixture.detectChanges();
    http.expectOne((r) => r.url.endsWith('/auth/me/')).flush({ id: 1, name: 'Marian' });
    http.expectOne((r) => r.url.includes('/dashboard/')).flush(DASHBOARD);
    fixture.detectChanges();
    return fixture.componentInstance;
  }

  it('el uso por integrante cuenta los viajes de hace 7 días', () => {
    const usage = load().usageByMember();

    // Sofía: 49 km (2/12) + 54 km (5/12)
    expect(usage.find((m) => m.userId === 2)?.km).toBe(103);
  });

  it('los últimos registros incluyen los de hace 7 días', () => {
    const ids = load()
      .recentRecords()
      .map((r) => r.id);

    expect(ids).toContain('trip-1');
    expect(ids).toContain('fuel-9');
  });
});
