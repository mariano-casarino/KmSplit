import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { restoreTime, useArgentinaTime } from '../../../testing/argentina-time';
import { HistoryComponent } from './history.component';

function trip(id: number, trip_date: string, start_km: number) {
  return {
    id,
    vehicle: 3,
    user: 1,
    settlement: null,
    trip_date,
    start_km,
    end_km: start_km + 10,
    km_traveled: 10,
    edited_by: null,
    created_at: '',
    updated_at: '',
  };
}

const DASHBOARD = {
  vehicle: { id: 3, name: 'Fiesta', current_km: 1000 },
  group: {
    id: 7,
    name: 'Familia',
    members: [{ id: 1, user: 1, user_name: 'Mariano', role: 'owner', is_active: true }],
  },
  trips: [trip(1, '2026-12-21', 1000), trip(2, '2026-12-22', 1010), trip(3, '2026-12-29', 1020)],
  fuel_loads: [],
  settlements: [],
};

describe('HistoryComponent (últimos 7 días en Argentina, 22:30)', () => {
  let http: HttpTestingController;

  beforeEach(async () => {
    // A esta hora en UTC ya es 30/12.
    useArgentinaTime('2026-12-29T22:30');

    await TestBed.configureTestingModule({
      imports: [HistoryComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: {
              paramMap: convertToParamMap({ id: '3' }),
              queryParamMap: convertToParamMap({}),
              data: { scope: 'week' },
            },
            queryParamMap: of(convertToParamMap({})),
          },
        },
      ],
    }).compileComponents();

    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => restoreTime());

  it('incluye lo de hace 7 días y deja afuera lo anterior', () => {
    const fixture = TestBed.createComponent(HistoryComponent);
    fixture.detectChanges();
    http.expectOne((r) => r.url.endsWith('/auth/me/')).flush({ id: 1, name: 'Mariano' });
    http.expectOne((r) => r.url.endsWith('/vehicles/3/dashboard/')).flush(DASHBOARD);
    fixture.detectChanges();

    expect(fixture.componentInstance.records().map((r) => r.id)).toEqual(['trip-3', 'trip-2']);
    // la etiqueta de cada fila muestra el día guardado
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('29/12');
    expect(text).toContain('22/12');
  });
});
