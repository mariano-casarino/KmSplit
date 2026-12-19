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
          useValue: {
            snapshot: { paramMap: { get: (name: string) => (name === 'id' ? '3' : null) } },
          },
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

  it('el km editable abre el teclado numérico (los km son enteros)', () => {
    const fixture = render(vehicle({ current_km: 1000, current_km_editable: true }));

    const input = (fixture.nativeElement as HTMLElement).querySelector('#vehicle-km');
    expect(input?.getAttribute('inputmode')).toBe('numeric');
  });
});

describe('AdminComponent (código de invitación, W-04)', () => {
  let http: HttpTestingController;

  const sofia = {
    ...group.members[0],
    id: 2,
    user: 2,
    user_name: 'Sofía',
    user_email: 'sofia@test.com',
    role: 'member',
  };

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [AdminComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: { paramMap: { get: (name: string) => (name === 'id' ? '3' : null) } },
          },
        },
      ],
    }).compileComponents();

    http = TestBed.inject(HttpTestingController);
  });

  function render(data: typeof group = group) {
    const fixture = TestBed.createComponent(AdminComponent);
    fixture.detectChanges();
    http
      .expectOne((r) => r.url.endsWith('/auth/me/'))
      .flush({ id: 1, name: 'Mariano', email: 'mariano@test.com' });
    http.expectOne((r) => r.method === 'GET' && r.url.endsWith('/vehicles/3/')).flush(vehicle());
    http.expectOne((r) => r.url.endsWith('/groups/7/')).flush(data);
    fixture.detectChanges();
    return fixture;
  }

  function text(fixture: ReturnType<typeof render>): string {
    return fixture.nativeElement.textContent as string;
  }

  function newCodeButton(fixture: ReturnType<typeof render>): HTMLButtonElement | undefined {
    const buttons = Array.from(
      fixture.nativeElement.querySelectorAll('button'),
    ) as HTMLButtonElement[];
    return buttons.find((b) => b.textContent?.includes('Generar nuevo código'));
  }

  it('el dueño genera un código nuevo después de confirmar', () => {
    const fixture = render();

    newCodeButton(fixture)!.click();
    fixture.detectChanges();
    expect(text(fixture)).toContain('El código actual va a dejar de funcionar');

    fixture.componentInstance.confirmRegenerateCode();
    const req = http.expectOne(
      (r) => r.method === 'POST' && r.url.endsWith('/groups/7/invite-code/'),
    );
    req.flush({ ...group, invite_code: 'NUEVO123' });
    fixture.detectChanges();

    expect(text(fixture)).toContain('NUEVO123');
    expect(text(fixture)).not.toContain('ABC12345');
  });

  it('si cancela, no se pide nada', () => {
    const fixture = render();

    newCodeButton(fixture)!.click();
    fixture.componentInstance.cancelRegenerateCode();

    http.expectNone((r) => r.url.endsWith('/invite-code/'));
    expect(text(fixture)).toContain('ABC12345');
  });

  it('si el back lo rechaza, muestra su mensaje', () => {
    const fixture = render();

    newCodeButton(fixture)!.click();
    fixture.componentInstance.confirmRegenerateCode();
    http
      .expectOne((r) => r.url.endsWith('/groups/7/invite-code/'))
      .flush(
        { detail: 'Solo el dueño o un administrador puede generar un código nuevo.' },
        { status: 403, statusText: 'Forbidden' },
      );
    fixture.detectChanges();

    expect(text(fixture)).toContain(
      'Solo el dueño o un administrador puede generar un código nuevo.',
    );
  });

  it('un integrante sin rol de admin no ve el botón', () => {
    const fixture = render({ ...group, members: [{ ...group.members[0], role: 'member' }] });

    expect(newCodeButton(fixture)).toBeUndefined();
  });

  it('al sacar a alguien avisa que el código va a cambiar', () => {
    const fixture = render({ ...group, members: [group.members[0], sofia] });

    fixture.componentInstance.removeMember(sofia as never);
    fixture.detectChanges();

    expect(text(fixture)).toContain('El código de invitación va a cambiar');
  });
});
