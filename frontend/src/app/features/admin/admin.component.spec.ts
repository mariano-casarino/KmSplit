import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, provideRouter } from '@angular/router';
import { beforeEach, describe, expect, it } from 'vitest';

import { AdminComponent } from './admin.component';

const KM_RULE =
  'Los km se actualizan solos con cada carga. Si el km de la última carga quedó mal, editá esa carga.';

function vehicle(overrides: Record<string, unknown> = {}) {
  return {
    id: 3,
    group: 7,
    name: 'Fiesta',
    fuel_type: 'nafta',
    photo_url: '',
    current_km: 1100,
    current_km_editable: false,
    split_unassigned_km_all_members: true,
    created_at: '2026-07-01T10:00:00Z',
    ...overrides,
  };
}

const group = {
  id: 7,
  name: 'Familia',
  avatar_url: '',
  invite_code: 'ABC12345',
  created_by: 1,
  created_at: '2026-07-01T10:00:00Z',
  members: [
    {
      id: 1,
      user: 1,
      user_name: 'Mariano',
      user_email: 'mariano@test.com',
      user_avatar: '',
      role: 'owner',
      is_active: true,
      joined_at: '2026-07-01T10:00:00Z',
    },
  ],
};

describe('AdminComponent (km actuales, M-06)', () => {
  let http: HttpTestingController;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [AdminComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { paramMap: { get: (name: string) => (name === 'id' ? '3' : null) } } },
        },
      ],
    }).compileComponents();

    http = TestBed.inject(HttpTestingController);
  });

  function render(data: ReturnType<typeof vehicle>) {
    const fixture = TestBed.createComponent(AdminComponent);
    fixture.detectChanges();
    http
      .expectOne((r) => r.url.endsWith('/auth/me/'))
      .flush({ id: 1, name: 'Mariano', email: 'mariano@test.com' });
    http.expectOne((r) => r.method === 'GET' && r.url.endsWith('/vehicles/3/')).flush(data);
    http.expectOne((r) => r.url.endsWith('/groups/7/')).flush(group);
    fixture.detectChanges();
    return fixture;
  }

  function save(fixture: ReturnType<typeof render>) {
    fixture.componentInstance.requestSaveVehicle();
    fixture.componentInstance.confirmSaveVehicle();
    return http.expectOne((r) => r.method === 'PATCH' && r.url.endsWith('/vehicles/3/'));
  }

  it('con liquidaciones el km se muestra como texto y no se manda al guardar', () => {
    const fixture = render(vehicle({ current_km_editable: false }));
    const el: HTMLElement = fixture.nativeElement;

    expect(el.querySelector('#vehicle-km')).toBeNull();
    expect(el.textContent).toContain('1100 km');
    expect(el.textContent).toContain(KM_RULE);

    fixture.componentInstance.form.controls.name.setValue('Fiesta nuevo');
    const patch = save(fixture);

    expect(fixture.componentInstance.kmWarning()).toBe(false);
    expect(patch.request.body).toEqual({ name: 'Fiesta nuevo', fuel_type: 'nafta' });
    patch.flush(vehicle({ name: 'Fiesta nuevo' }));
  });

  it('sin liquidaciones el km se edita y se manda si cambió', () => {
    const fixture = render(vehicle({ current_km: 1000, current_km_editable: true }));
    const el: HTMLElement = fixture.nativeElement;

    expect(el.querySelector('#vehicle-km')).not.toBeNull();

    fixture.componentInstance.form.controls.current_km.setValue(900);
    const patch = save(fixture);

    expect(fixture.componentInstance.kmWarning()).toBe(true);
    expect(patch.request.body).toEqual({ name: 'Fiesta', fuel_type: 'nafta', current_km: 900 });
    patch.flush(vehicle({ current_km: 900, current_km_editable: true }));
  });

  it('si el km no cambió no lo manda', () => {
    const fixture = render(vehicle({ current_km: 1000, current_km_editable: true }));

    fixture.componentInstance.form.controls.name.setValue('Fiesta nuevo');
    const patch = save(fixture);

    expect(patch.request.body).toEqual({ name: 'Fiesta nuevo', fuel_type: 'nafta' });
    patch.flush(vehicle({ name: 'Fiesta nuevo', current_km: 1000, current_km_editable: true }));
  });

  it('si el back rechaza el km muestra su mensaje', () => {
    // la pantalla se abrió antes de que alguien registrara la primera carga
    const fixture = render(vehicle({ current_km: 1000, current_km_editable: true }));

    fixture.componentInstance.form.controls.current_km.setValue(900);
    save(fixture).flush({ current_km: [KM_RULE] }, { status: 400, statusText: 'Bad Request' });
    fixture.detectChanges();

    // el error va debajo del botón: la pantalla de ajustes sigue a la vista
    const el: HTMLElement = fixture.nativeElement;
    expect(fixture.componentInstance.vehicleSaveError()).toBe(KM_RULE);
    expect(el.querySelector('.vehicle-edit-form')?.textContent).toContain(KM_RULE);
    expect(fixture.componentInstance.errorMessage()).toBeNull();
  });

  it('con un back que todavía no informa si es editable, se edita como antes', () => {
    const data = vehicle({ current_km: 1000 });
    delete (data as Record<string, unknown>)['current_km_editable'];
    const fixture = render(data);

    expect((fixture.nativeElement as HTMLElement).querySelector('#vehicle-km')).not.toBeNull();
  });
});
