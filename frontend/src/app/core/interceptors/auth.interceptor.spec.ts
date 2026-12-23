import { HttpClient, provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { environment } from '../../../environments/environment';
import { authInterceptor } from './auth.interceptor';

const api = environment.apiUrl;
const ACCESS = 'kmsplit_access_token';

describe('authInterceptor: solo un 401 sin refresh cierra la sesión', () => {
  let http: HttpClient;
  let backend: HttpTestingController;
  let navigate: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    localStorage.setItem(ACCESS, 'token-viejo');
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
        provideRouter([]),
      ],
    });
    http = TestBed.inject(HttpClient);
    backend = TestBed.inject(HttpTestingController);
    navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
  });

  afterEach(() => {
    backend.verify();
    localStorage.clear();
  });

  it.each([403, 404])('un %i de un recurso le llega al componente y la sesión sigue', (status) => {
    const errors: number[] = [];
    http.get(`${api}/vehicles/22/dashboard/`).subscribe({ error: (e) => errors.push(e.status) });

    backend
      .expectOne(`${api}/vehicles/22/dashboard/`)
      .flush({ detail: 'No.' }, { status, statusText: 'Error' });

    expect(errors).toEqual([status]);
    backend.expectNone(`${api}/auth/refresh/`);
    backend.expectNone(`${api}/auth/logout/`);
    expect(localStorage.getItem(ACCESS)).toBe('token-viejo');
    expect(navigate).not.toHaveBeenCalled();
  });

  it('un 401 renueva el token y reintenta el pedido', () => {
    let body: unknown;
    http.get(`${api}/groups/`).subscribe((b) => (body = b));

    backend.expectOne(`${api}/groups/`).flush({}, { status: 401, statusText: 'Unauthorized' });
    backend.expectOne(`${api}/auth/refresh/`).flush({ access: 'token-nuevo', refresh: '' });
    const retry = backend.expectOne(`${api}/groups/`);
    expect(retry.request.headers.get('Authorization')).toBe('Bearer token-nuevo');
    retry.flush([]);

    expect(body).toEqual([]);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('un 401 con el refresh rechazado cierra la sesión y manda al login', () => {
    http.get(`${api}/groups/`).subscribe({ error: () => undefined });

    backend.expectOne(`${api}/groups/`).flush({}, { status: 401, statusText: 'Unauthorized' });
    backend
      .expectOne(`${api}/auth/refresh/`)
      .flush({ detail: 'La sesión expiró.' }, { status: 401, statusText: 'Unauthorized' });
    backend.expectOne(`${api}/auth/logout/`).flush({});

    expect(localStorage.getItem(ACCESS)).toBeNull();
    expect(navigate).toHaveBeenCalledWith(['/login']);
  });
});
