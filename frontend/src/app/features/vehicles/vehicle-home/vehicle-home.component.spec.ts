import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, provideRouter } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { VehicleService } from '../../../core/services/vehicle.service';
import { VehicleHomeComponent } from './vehicle-home.component';

function paramMap(params: Record<string, string>) {
  return {
    get: (name: string) => params[name] ?? null,
    has: (name: string) => name in params,
    getAll: () => [],
    keys: Object.keys(params),
  };
}

describe('VehicleHomeComponent: vehículo que ya no es del usuario', () => {
  let http: HttpTestingController;
  let navigate: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    // el último vehículo guardado es el 22, de un grupo del que salió
    localStorage.setItem('kmsplit_last_vehicle', '22');
    await TestBed.configureTestingModule({
      imports: [VehicleHomeComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { paramMap: paramMap({ id: '22' }), queryParamMap: paramMap({}) } },
        },
      ],
    }).compileComponents();
    http = TestBed.inject(HttpTestingController);
    navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
  });

  afterEach(() => localStorage.clear());

  /** Abre el inicio del vehículo 22 y el dashboard responde con `status`. */
  function openWithDashboardStatus(status: number) {
    const fixture = TestBed.createComponent(VehicleHomeComponent);
    fixture.detectChanges();
    for (const req of http.match(() => true)) {
      const url = req.request.url;
      if (url.includes('/auth/me/')) {
        req.flush({ id: 33, name: 'Lucía', email: 'lucia@test.com' });
      } else if (url.includes('/vehicles/22/dashboard/')) {
        req.flush({ detail: 'No encontrado.' }, { status, statusText: 'Error' });
      } else {
        req.flush({ count: 0 });
      }
    }
    fixture.detectChanges();
    return fixture;
  }

  const listRequest = (list: string) => http.expectOne((r) => r.url.endsWith(`/${list}/`));

  it.each([404, 403])('con un %i descarta el último vehículo y vuelve al inicio', (status) => {
    const fixture = openWithDashboardStatus(status);
    expect(TestBed.inject(VehicleService).getLastVehicleId()).toBeNull();
    listRequest('groups').flush([{ id: 8, name: 'Trabajo', members: [] }]);
    listRequest('vehicles').flush([]);

    expect(navigate).toHaveBeenCalledWith(['/vehiculos'], { replaceUrl: true });
    expect(fixture.nativeElement.textContent).not.toContain('Reintentar');
  });

  it('si después no se puede consultar a dónde ir, vuelve al inicio igual', () => {
    openWithDashboardStatus(404);
    listRequest('groups').error(new ProgressEvent('error'));

    expect(navigate).toHaveBeenCalledWith(['/vehiculos'], { replaceUrl: true });
  });

  it('si no era el último vehículo, vuelve al inicio sin tocar el guardado', () => {
    localStorage.setItem('kmsplit_last_vehicle', '3');
    openWithDashboardStatus(404);

    http.expectNone((r) => r.url.endsWith('/groups/'));
    expect(TestBed.inject(VehicleService).getLastVehicleId()).toBe(3);
    expect(navigate).toHaveBeenCalledWith(['/vehiculos'], { replaceUrl: true });
  });

  it('si ya se fue a otra pantalla, no lo mueve de ahí', () => {
    const fixture = openWithDashboardStatus(404);
    const groups = listRequest('groups');
    fixture.destroy();

    expect(groups.cancelled).toBe(true);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('un error de otro tipo sigue ofreciendo reintentar y no descarta nada', () => {
    const fixture = openWithDashboardStatus(500);

    expect(TestBed.inject(VehicleService).getLastVehicleId()).toBe(22);
    expect(navigate).not.toHaveBeenCalled();
    expect(fixture.nativeElement.textContent).toContain('Reintentar');
  });
});
