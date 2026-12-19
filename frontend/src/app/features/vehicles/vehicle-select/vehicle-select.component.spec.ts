import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Group } from '../../../core/models/group.model';
import { GroupService } from '../../../core/services/group.service';
import { VehicleService } from '../../../core/services/vehicle.service';
import { VehicleSelectComponent } from './vehicle-select.component';

const ARCHIVE_WARNING =
  'Sos el único integrante: al salir, nadie más va a poder entrar al grupo. ' +
  'Si tiene viajes o cargas, se archiva con todo su historial; si no, se elimina junto con sus vehículos.';

function member(user: number, role: 'owner' | 'admin' | 'member', is_active = true) {
  return {
    id: user,
    user,
    user_name: `Usuario ${user}`,
    user_email: `u${user}@test.com`,
    user_avatar: '',
    role,
    is_active,
    joined_at: '2026-07-01T10:00:00Z',
  };
}

function group(members: ReturnType<typeof member>[]): Group {
  return {
    id: 7,
    name: 'Familia',
    avatar_url: '',
    invite_code: 'ABC12345',
    created_by: 1,
    created_at: '2026-07-01T10:00:00Z',
    members,
  } as Group;
}

describe('VehicleSelectComponent: aviso al salir del grupo (M-13)', () => {
  let http: HttpTestingController;

  beforeEach(async () => {
    localStorage.setItem('kmsplit_active_group', '7');
    await TestBed.configureTestingModule({
      imports: [VehicleSelectComponent],
      providers: [provideHttpClient(), provideHttpClientTesting(), provideRouter([])],
    }).compileComponents();
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => localStorage.clear());

  function render(data: Group) {
    const fixture = TestBed.createComponent(VehicleSelectComponent);
    http
      .expectOne((r) => r.url.endsWith('/auth/me/'))
      .flush({ id: 1, name: 'Mariano', email: 'mariano@test.com' });
    http.expectOne((r) => r.url.endsWith('/groups/7/')).flush(data);
    http.expectOne((r) => r.url.endsWith('/vehicles/')).flush([]);
    fixture.detectChanges();
    return fixture.componentInstance;
  }

  it('el único integrante se entera de que el grupo se archiva si tiene historial', () => {
    const data = group([member(1, 'owner'), member(2, 'member', false)]);
    const component = render(data);

    component.requestLeaveGroup(data);

    expect(component.leaveWarning()).toBe(ARCHIVE_WARNING);
  });

  it('también si el único que queda no es el dueño', () => {
    const data = group([member(1, 'member'), member(2, 'owner', false)]);
    const component = render(data);

    component.requestLeaveGroup(data);

    expect(component.leaveWarning()).toBe(ARCHIVE_WARNING);
  });

  it('si quedan otros, el dueño sigue viendo que pasa a cargo del más antiguo', () => {
    const data = group([member(1, 'owner'), member(2, 'member')]);
    const component = render(data);

    component.requestLeaveGroup(data);

    expect(component.leaveWarning()).toBe(
      'Como sos el dueño, el grupo quedará a cargo del integrante más antiguo.',
    );
  });
});

describe('VehicleSelectComponent: qué queda guardado después de salir del grupo', () => {
  let http: HttpTestingController;

  beforeEach(async () => {
    localStorage.setItem('kmsplit_active_group', '7');
    await TestBed.configureTestingModule({
      imports: [VehicleSelectComponent],
      providers: [provideHttpClient(), provideHttpClientTesting(), provideRouter([])],
    }).compileComponents();
    http = TestBed.inject(HttpTestingController);
    // después de salir va al selector de grupos: acá solo importa qué quedó guardado
    vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
  });

  afterEach(() => localStorage.clear());

  const vehicle = (id: number, groupId: number) => ({ id, group: groupId, name: `Auto ${id}` });

  /** Sale del grupo 7; el usuario ve los vehículos `vehicles` (de todos sus grupos). */
  function leaveGroup(vehicles: ReturnType<typeof vehicle>[]) {
    const data = group([member(1, 'owner'), member(2, 'member')]);
    const fixture = TestBed.createComponent(VehicleSelectComponent);
    http
      .expectOne((r) => r.url.endsWith('/auth/me/'))
      .flush({ id: 1, name: 'Mariano', email: 'mariano@test.com' });
    http.expectOne((r) => r.url.endsWith('/groups/7/')).flush(data);
    http.expectOne((r) => r.url.endsWith('/vehicles/')).flush(vehicles);
    fixture.detectChanges();

    const component = fixture.componentInstance;
    component.requestLeaveGroup(data);
    component.confirmLeaveGroup();
    http
      .expectOne((r) => r.method === 'POST' && r.url.endsWith('/groups/7/leave/'))
      .flush({ detail: 'Saliste del grupo.' });
  }

  it('descarta el último vehículo si era de ese grupo', () => {
    localStorage.setItem('kmsplit_last_vehicle', '22');

    leaveGroup([vehicle(22, 7), vehicle(4, 8)]);

    expect(TestBed.inject(VehicleService).getLastVehicleId()).toBeNull();
    expect(TestBed.inject(GroupService).getActiveGroupId()).toBeNull();
  });

  it('conserva el último vehículo si es de otro grupo', () => {
    localStorage.setItem('kmsplit_last_vehicle', '4');

    leaveGroup([vehicle(22, 7), vehicle(4, 8)]);

    expect(TestBed.inject(VehicleService).getLastVehicleId()).toBe(4);
  });

  it('los vehículos cacheados se vuelven a pedir', () => {
    leaveGroup([vehicle(22, 7)]);

    TestBed.inject(VehicleService).list().subscribe();
    http.expectOne((r) => r.method === 'GET' && r.url.endsWith('/vehicles/')).flush([]);
  });
});
