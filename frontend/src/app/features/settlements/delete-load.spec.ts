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
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { PagosComponent } from '../summary/pagos/pagos.component';
import { SettlementDetailComponent } from './settlement-detail/settlement-detail.component';

@Component({ template: 'Otra pantalla' })
class OtherStub {}

const LIST = '/vehiculo/3/resumen/pagos';

function settlement(id: number) {
  const detail = (user: number, user_name: string, amount_owed: number, paid: boolean) => ({
    id: id * 10 + user,
    user,
    user_name,
    registered_km: 10,
    unassigned_km_share: 0,
    km_driven: 10,
    percentage: 10,
    amount_owed,
    paid,
    paid_amount: null,
  });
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
    details: [detail(1, 'Mariano', 9000, true), detail(2, 'Lucía', 1000, false)],
  };
}

function dashboard(...ids: number[]) {
  const members = [1, 2].map((user) => ({ id: user, user, role: 'owner', is_active: true }));
  return {
    vehicle: { id: 3, name: 'Fiesta', current_km: 1000 },
    group: { id: 7, name: 'Familia', members },
    trips: [],
    fuel_loads: ids.map((id) => ({ id: id * 10, vehicle: 3, loaded_by: 1, liters: 20 })),
    settlements: ids.map(settlement),
  };
}

describe.each([
  ['Liquidación', '/vehiculo/3/liquidacion/9'],
  ['Cargas', LIST],
])('Eliminar la carga desde %s', (screen, URL) => {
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
          { path: '**', component: OtherStub },
        ]),
      ],
    });
    http = TestBed.inject(HttpTestingController);
    harness = await RouterTestingHarness.create('/vehiculo/3/historial');
    await harness.navigateByUrl(URL);
    http.expectOne((r) => r.url.endsWith('/auth/me/')).flush({ id: 1, name: 'Mariano' });
    dashboardRequest().flush(dashboard(9, 8));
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
      .match((r) => r.method === 'GET' && r.url.endsWith('/fuel-loads/90/'))
      .forEach((req) => req.flush({ id: 90, vehicle: 3, loaded_by: 1, liters: 20 }));
    http
      .match((r) => r.url.includes('/notifications/'))
      .forEach((req) => req.flush(req.request.url.includes('count') ? { count: 0 } : []));
    harness.detectChanges();
  }

  const url = () => TestBed.inject(Router).url;
  const text = () => harness.routeNativeElement?.textContent?.replace(/\s+/g, ' ') ?? '';
  const notice = () =>
    harness.routeNativeElement!.querySelector('[role=alert]')?.textContent?.trim();
  const dashboardRequest = () => http.expectOne((r) => r.url.endsWith('/vehicles/3/dashboard/'));
  const deleteButton = () =>
    harness.routeNativeElement!.querySelector<HTMLButtonElement>('.delete-btn');

  /** Toca Eliminar, confirma y devuelve el pedido que salió. */
  function remove(): TestRequest {
    deleteButton()!.click();
    harness.detectChanges();
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('app-confirm-dialog button')];
    buttons.find((b) => b.textContent?.includes('Sí, eliminar'))!.click();
    harness.detectChanges();
    return http.expectOne((r) => r.method === 'DELETE' && r.url.endsWith('/fuel-loads/90/'));
  }

  function fail(req: TestRequest, status: number): void {
    if (status === 0) req.error(new ProgressEvent('error'));
    else req.flush({ detail: 'x' }, { status, statusText: 'x' });
    harness.detectChanges();
  }

  const dialog = () => document.querySelector('app-confirm-dialog');
  const cards = () => harness.routeNativeElement!.querySelectorAll('.settlement-card').length;

  /** La liquidación sigue entera, sin el diálogo. */
  function expectScreen(): void {
    expect(url()).toBe(URL);
    expect(text()).toContain('900 → 1.000');
    expect(harness.routeNativeElement!.querySelectorAll('.detail-row')).toHaveLength(2);
    expect(dialog()).toBeNull();
  }

  it.each([0, 500, 503])('con un error %i avisa sin perder la pantalla', (status) => {
    fail(remove(), status);

    // el aviso no espera a que se pueda releer
    expect(notice()).toBe('No pudimos eliminar la carga. Probá de nuevo.');
    expectScreen();

    fail(dashboardRequest(), status);
    settle();
    expect(notice()).toBe('No pudimos eliminar la carga. Probá de nuevo.');
    expectScreen();
  });

  it('se puede probar de nuevo, y el aviso se va', async () => {
    fail(remove(), 503);
    dashboardRequest().flush(dashboard(9, 8));
    settle();
    expect(notice()).toContain('No pudimos');

    const again = remove();
    expect(notice()).toBeUndefined();
    again.flush(null);
    await harness.fixture.whenStable();
    settle();
    expect(dialog()).toBeNull();
    if (screen === 'Cargas') {
      expect(url()).toBe(LIST);
      expect(notice()).toBeUndefined();
      expect(cards()).toBe(1);
    } else {
      expect(url()).toBe('/vehiculo/3/historial');
    }
  });

  it('si vuelve a tocar Eliminar antes de la relectura, no le cierra el diálogo', () => {
    fail(remove(), 503);
    deleteButton()!.click();
    dashboardRequest().flush(dashboard(9, 8));
    settle();

    expect(dialog()).not.toBeNull();
    expect(notice()).toBeUndefined();
  });

  it('si ya no es la última carga, lo explica y saca los botones', () => {
    fail(remove(), 403);
    dashboardRequest().flush(dashboard(10, 9, 8));
    settle();

    expect(notice()).toContain('Quizás dejó de ser la última carga del vehículo.');
    expectScreen();
    expect(deleteButton()).toBeNull();
  });

  it('si otro ya la había eliminado, avisa en la lista', async () => {
    fail(remove(), 404);
    dashboardRequest().flush(dashboard(8));
    await harness.fixture.whenStable();
    settle();

    expect(url()).toBe(LIST);
    expect(notice()).toBe('Esa liquidación ya no existe: se eliminó la carga.');
    expect(cards()).toBe(1);
    expect(dialog()).toBeNull();
  });

  it('si se eliminó pero se perdió la respuesta, también', async () => {
    fail(remove(), 0);
    dashboardRequest().flush(dashboard(8));
    await harness.fixture.whenStable();
    settle();

    expect(url()).toBe(LIST);
    expect(notice()).toBe('Esa liquidación ya no existe: se eliminó la carga.');
    expect(cards()).toBe(1);
  });

  if (screen === 'Cargas') {
    it('si ya la habían eliminado y no se puede releer, la saca de la lista igual', () => {
      fail(remove(), 404);
      fail(dashboardRequest(), 503);
      settle();

      expect(notice()).toBe('Esa liquidación ya no existe: se eliminó la carga.');
      expect(cards()).toBe(1);
    });
  }

  it('si la sesión venció no relee: eso manda al login', () => {
    fail(remove(), 401);
    http.expectNone((r) => r.url.endsWith('/dashboard/'));
  });

  it('si mientras tanto tildó un pago, la relectura no se lo pisa', () => {
    fail(remove(), 503);
    const reread = dashboardRequest();
    const lucia = () => harness.routeNativeElement!.querySelector('button.paid-checkbox')!;
    (lucia() as HTMLButtonElement).click();
    const paid = settlement(9);
    paid.details[1].paid = true;
    http.expectOne((r) => r.url.includes('/mark_paid/')).flush(paid);
    harness.detectChanges();
    expect(notice()).toBeUndefined();

    expect(reread.cancelled).toBe(true);
    settle();
    expect(lucia().classList.contains('checked')).toBe(true);
  });

  it.each([204, 404, 503])(
    'si ya se fue de la pantalla, la respuesta %i no lo mueve de ahí',
    async (status) => {
      const pending = remove();
      await harness.navigateByUrl('/vehiculo/3/viaje');
      expect(pending.cancelled).toBe(false); // la carga se elimina igual
      if (status === 204) pending.flush(null);
      else fail(pending, status);
      http.match((r) => r.url.endsWith('/dashboard/')).forEach((req) => req.flush(dashboard(8)));
      await harness.fixture.whenStable();
      expect(url()).toBe('/vehiculo/3/viaje');
    },
  );
});
