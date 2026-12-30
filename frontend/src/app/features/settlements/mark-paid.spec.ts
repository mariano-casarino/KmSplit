import { Location } from '@angular/common';
import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  TestRequest,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PagosComponent } from '../summary/pagos/pagos.component';
import { SettlementDetailComponent } from './settlement-detail/settlement-detail.component';

@Component({ template: '' })
class HistoryStub {}

const LIST = '/vehiculo/3/resumen/pagos';

function detail(id: number, user: number, user_name: string, amount_owed: number, paid: boolean) {
  return {
    id,
    user,
    user_name,
    registered_km: 10,
    unassigned_km_share: 0,
    km_driven: 10,
    percentage: 10,
    amount_owed,
    paid,
    paid_amount: paid && user !== 1 ? amount_owed : null,
  };
}

function settlement(id: number, details: ReturnType<typeof detail>[]) {
  return {
    id,
    vehicle: 3,
    fuel_load: id * 10,
    period_start_km: id * 100,
    period_end_km: id * 100 + 100,
    total_amount: 10000,
    unassigned_km: 0,
    status: 'pendiente',
    status_updated_by: null,
    load_date: '2026-07-10',
    loaded_by: 1,
    loaded_by_name: 'Mariano',
    created_at: '2026-07-10T10:00:00Z',
    details,
  };
}

const OLDER = settlement(8, [
  detail(81, 1, 'Mariano', 4000, true),
  detail(82, 2, 'Lucía', 7, true),
]);

function dashboard(...settlements: ReturnType<typeof settlement>[]) {
  const members = [1, 2, 4].map((user) => ({ id: user, user, role: 'owner', is_active: true }));
  return {
    vehicle: { id: 3, name: 'Fiesta', current_km: 1000 },
    group: { id: 7, name: 'Familia', members },
    trips: [],
    fuel_loads: settlements.map((s) => ({ id: s.fuel_load, vehicle: 3, loaded_by: 1, liters: 20 })),
    settlements,
  };
}

/** Lucía debe $1.000 y Ana ya pagó $3.000. */
const BEFORE = settlement(9, [
  detail(91, 1, 'Mariano', 6000, true),
  detail(92, 2, 'Lucía', 1000, false),
  detail(94, 4, 'Ana', 3000, true),
]);
/** Recalculada: las partes son otras (otro id) y Lucía debe $2.500. */
const RECALCULATED = settlement(9, [
  detail(95, 1, 'Mariano', 4500, true),
  detail(96, 2, 'Lucía', 2500, false),
  detail(97, 4, 'Ana', 3000, true),
]);

describe.each([
  ['Liquidación', '/vehiculo/3/liquidacion/9'],
  ['Cargas', LIST],
])('Marcar un pago en %s', (screen, url) => {
  let http: HttpTestingController;
  let harness: RouterTestingHarness;

  beforeEach(async () => {
    localStorage.setItem('kmsplit_access_token', 'at');
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([
          { path: 'vehiculo/:id/liquidacion/:settlementId', component: SettlementDetailComponent },
          { path: 'vehiculo/:id/resumen/pagos', component: PagosComponent },
          { path: '**', component: HistoryStub },
        ]),
      ],
    });
    http = TestBed.inject(HttpTestingController);
    harness = await RouterTestingHarness.create('/vehiculo/3/historial');
    await harness.navigateByUrl(url);
    http.expectOne((r) => r.url.endsWith('/auth/me/')).flush({ id: 1, name: 'Mariano' });
    dashboardRequest().flush(dashboard(BEFORE, OLDER));
    settle();
  });

  afterEach(() => {
    settle();
    localStorage.clear();
    http.verify();
  });

  /** Responde lo que piden de fondo la carga y la campana, y dibuja. */
  function settle(): void {
    http
      .match((r) => r.url.endsWith('/fuel-loads/90/'))
      .forEach((req) => req.flush({ id: 90, vehicle: 3, loaded_by: 1, liters: 20 }));
    http
      .match((r) => r.url.includes('/notifications/'))
      .forEach((req) => req.flush(req.request.url.includes('count') ? { count: 0 } : []));
    harness.detectChanges();
  }

  const dashboardRequest = () => http.expectOne((r) => r.url.endsWith('/vehicles/3/dashboard/'));
  const text = () => harness.routeNativeElement?.textContent?.replace(/\s+/g, ' ') ?? '';

  function row(name: string): HTMLElement {
    const rows = [...harness.routeNativeElement!.querySelectorAll<HTMLElement>('.detail-row')];
    return rows.find((r) => r.querySelector('.detail-name')?.textContent?.includes(name))!;
  }
  const box = (name: string) => row(name).querySelector<HTMLButtonElement>('.paid-checkbox')!;
  const isTicked = (name: string) => box(name).classList.contains('checked');

  /** Toca el tilde y devuelve el pedido que salió. */
  function tap(name: string): TestRequest {
    box(name).click();
    harness.detectChanges();
    return http.expectOne((r) => r.url.includes('/mark_paid/'));
  }

  function fail(req: TestRequest, status: number): void {
    if (status === 0) req.error(new ProgressEvent('error'));
    else req.flush({ detail: 'x' }, { status, statusText: 'x' });
    harness.detectChanges();
  }

  describe.each([
    ['tildar', 'Lucía', 92, 96, true, 'volvé a marcar el pago'],
    ['destildar', 'Ana', 94, 97, false, 'antes de desmarcar el pago'],
  ])('%s', (_, name, id, newId, paid, advice) => {
    it('si se recalculó: muestra los montos nuevos y espera otro toque', () => {
      const mark = tap(name);
      expect(mark.request.url).toContain(`/settlements/9/details/${id}/mark_paid/`);
      expect(mark.request.body).toEqual({ paid });
      fail(mark, 404);
      dashboardRequest().flush(dashboard(RECALCULATED, OLDER));
      settle();

      expect(row('Lucía').textContent).toContain('$2.500');
      expect(text()).toContain('La liquidación se recalculó. Revisá los montos');
      expect(text()).toContain(advice);
      // no se vuelve a marcar solo: el tilde es el que tiene el servidor
      http.expectNone((r) => r.url.includes('/mark_paid/'));
      expect(isTicked(name)).toBe(!paid);

      const again = tap(name);
      expect(again.request.url).toContain(`/details/${newId}/mark_paid/`);
      expect(again.request.body).toEqual({ paid });
      again.flush({
        ...RECALCULATED,
        details: RECALCULATED.details.map((d) => (d.id === newId ? { ...d, paid } : d)),
      });
      settle();
      expect(isTicked(name)).toBe(paid);
      expect(text()).not.toContain('se recalculó');
    });

    it.each([0, 500, 503])('con un error %i avisa y no pierde la lista', (status) => {
      fail(tap(name), status);

      // el aviso no espera a que se pueda releer
      expect(text()).toContain(
        paid ? 'No pudimos marcar el pago.' : 'No pudimos desmarcar el pago.',
      );
      expect(row('Lucía').textContent).toContain('$1.000');
      expect(isTicked(name)).toBe(!paid);
      expect(box(name).disabled).toBe(false);

      fail(dashboardRequest(), status);
      settle();
      expect(text()).toContain('No pudimos');
      expect(row('Lucía').textContent).toContain('$1.000');
      expect(isTicked(name)).toBe(!paid);
    });

    it('si el cambio se guardó pero se perdió la respuesta, el tilde queda como en el servidor', () => {
      fail(tap(name), 0);
      const saved = BEFORE.details.map((d) => (d.id === id ? { ...d, paid } : d));
      dashboardRequest().flush(dashboard(settlement(9, saved), OLDER));
      settle();

      expect(isTicked(name)).toBe(paid);
      expect(text()).not.toContain('No pudimos');
    });
  });

  it('si la carga se borró: avisa en la lista, sin la liquidación y sin repetir', async () => {
    fail(tap('Lucía'), 404);
    dashboardRequest().flush(dashboard(OLDER));
    await harness.fixture.whenStable();
    settle();
    http.expectNone((r) => r.url.includes('/mark_paid/'));

    expect(TestBed.inject(Router).url).toBe(LIST);
    expect(text()).toContain('Esa liquidación ya no existe: se eliminó la carga.');
    expect(harness.routeNativeElement!.querySelectorAll('.settlement-card')).toHaveLength(1);
    expect(text()).toContain('900 km');
  });

  it('trae el aviso a la vista, porque lo que se tocó puede estar más abajo', async () => {
    // jsdom no lo implementa
    const shown: string[] = [];
    HTMLElement.prototype.scrollIntoView = function () {
      shown.push(this.textContent!.trim());
    };
    try {
      fail(tap('Lucía'), 503);
      harness.detectChanges();
      dashboardRequest().flush(dashboard(BEFORE, OLDER));
      settle();
      expect(shown).toEqual(['No pudimos marcar el pago. Probá de nuevo.']);

      fail(tap('Lucía'), 404);
      dashboardRequest().flush(dashboard(OLDER));
      await harness.fixture.whenStable();
      settle();
      expect(shown.slice(1)).toEqual(['Esa liquidación ya no existe: se eliminó la carga.']);
    } finally {
      delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
    }
  });

  it('si era la única liquidación, la lista vacía también lo explica', async () => {
    fail(tap('Lucía'), 404);
    dashboardRequest().flush(dashboard());
    await harness.fixture.whenStable();
    settle();

    expect(TestBed.inject(Router).url).toBe(LIST);
    expect(text()).toContain('Esa liquidación ya no existe');
    expect(text()).toContain('Todavía no hay liquidaciones');
  });

  it('si se recalculó pero no se puede releer, avisa y conserva lo que había', () => {
    fail(tap('Lucía'), 404);
    fail(dashboardRequest(), 503);
    settle();

    expect(text()).toContain('La liquidación cambió y no pudimos actualizarla. Probá de nuevo.');
    expect(row('Lucía').textContent).toContain('$1.000');
    expect(box('Lucía').disabled).toBe(false);
  });

  it('si la sesión venció no relee: eso manda al login', () => {
    fail(tap('Lucía'), 401);
    http.expectNone((r) => r.url.endsWith('/dashboard/'));
  });

  it('un toque nuevo descarta la relectura del intento anterior', () => {
    fail(tap('Lucía'), 500);
    const reread = dashboardRequest();
    const again = tap('Lucía');

    expect(reread.cancelled).toBe(true);
    expect(text()).not.toContain('No pudimos');
    again.flush({
      ...BEFORE,
      details: BEFORE.details.map((d) => (d.id === 92 ? { ...d, paid: true } : d)),
    });
    settle();
    expect(isTicked('Lucía')).toBe(true);
  });

  it('si ya se fue de la pantalla, no lo lleva a la lista', async () => {
    const mark = tap('Lucía');
    await harness.navigateByUrl('/vehiculo/3/historial');
    expect(mark.cancelled).toBe(false); // el pago se marca igual
    mark.flush({}, { status: 404, statusText: 'x' });
    dashboardRequest().flush(dashboard(OLDER));
    await harness.fixture.whenStable();

    expect(TestBed.inject(Router).url).toBe('/vehiculo/3/historial');
  });

  if (screen === 'Liquidación') {
    it('al volver a la lista por una carga borrada, "atrás" no pasa por la liquidación', async () => {
      const router = TestBed.inject(Router);
      const replaced: (boolean | undefined)[] = [];
      router.events.subscribe(() => replaced.push(router.currentNavigation()?.extras.replaceUrl));
      fail(tap('Lucía'), 404);
      dashboardRequest().flush(dashboard(OLDER));
      await harness.fixture.whenStable();
      settle();
      expect(replaced).toContain(true);
    });

    it('al volver más tarde a la lista, el aviso de la carga borrada no se repite', async () => {
      const router = TestBed.inject(Router);
      router.setUpLocationChangeListener();
      fail(tap('Lucía'), 404);
      dashboardRequest().flush(dashboard(OLDER));
      await harness.fixture.whenStable();
      settle();
      expect(text()).toContain('ya no existe');

      await router.navigateByUrl('/vehiculo/3/historial');
      TestBed.inject(Location).back();
      await vi.waitFor(() => expect(router.url).toBe(LIST));
      settle();
      expect(text()).toContain('Liquidaciones');
      expect(text()).not.toContain('ya no existe');
    });
  }
});
