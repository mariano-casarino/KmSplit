import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, provideRouter } from '@angular/router';
import { beforeEach, describe, expect, it } from 'vitest';

import { GroupJoinComponent } from './group-join.component';

const JOIN_LIMIT = 'Demasiados intentos. Probá de nuevo en un rato.';
const INVALID_CODE = 'Código inválido. Revisalo con quien te lo compartió.';

describe('GroupJoinComponent: errores al unirse (W-04)', () => {
  let http: HttpTestingController;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [GroupJoinComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        { provide: ActivatedRoute, useValue: { snapshot: { queryParamMap: { get: () => null } } } },
      ],
    }).compileComponents();
    http = TestBed.inject(HttpTestingController);
  });

  function submitAndFail(status: number, body: object | null) {
    const fixture = TestBed.createComponent(GroupJoinComponent);
    http.expectOne((r) => r.method === 'GET' && r.url.endsWith('/groups/')).flush([]);
    const component = fixture.componentInstance;
    component.form.setValue({ invite_code: 'ABC12345' });
    component.submit();
    http
      .expectOne((r) => r.method === 'POST' && r.url.endsWith('/groups/join/'))
      .flush(body, { status, statusText: 'error' });
    return component;
  }

  it('con el límite de intentos muestra el mensaje del back', () => {
    const component = submitAndFail(429, { detail: JOIN_LIMIT });

    expect(component.errorMessage()).toBe(JOIN_LIMIT);
  });

  it('con el límite y sin mensaje del back, muestra el mismo texto', () => {
    const component = submitAndFail(429, null);

    expect(component.errorMessage()).toBe(JOIN_LIMIT);
  });

  it('un código que no existe sigue mostrando "Código inválido"', () => {
    const component = submitAndFail(400, { invite_code: ['Código de invitación inválido'] });

    expect(component.errorMessage()).toBe(INVALID_CODE);
  });
});
