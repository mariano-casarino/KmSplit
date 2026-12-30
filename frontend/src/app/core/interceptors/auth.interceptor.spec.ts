import { HttpClient, provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { environment } from '../../../environments/environment';
import { authInterceptor } from './auth.interceptor';

const api = environment.apiUrl;
const ACCESS = 'kmsplit_access_token';
const REFRESH = 'kmsplit_refresh_token';

const UNAUTHORIZED = { status: 401, statusText: 'Unauthorized' };

describe('authInterceptor: solo un 401 del refresh cierra la sesión', () => {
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
    vi.useRealTimers();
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
    backend.expectOne(`${api}/auth/refresh/`).flush({ access: 'token-nuevo', refresh: 'r2' });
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
    expect(navigate).toHaveBeenCalledWith(['/login'], { replaceUrl: true });
  });

  it('si el pedido falla después de renovar, el error llega a la pantalla', () => {
    const errors: number[] = [];
    http.post(`${api}/trips/`, {}).subscribe({ error: (e) => errors.push(e.status) });

    backend.expectOne(`${api}/trips/`).flush({}, UNAUTHORIZED);
    backend.expectOne(`${api}/auth/refresh/`).flush({ access: 'token-nuevo', refresh: 'r2' });
    backend
      .expectOne(`${api}/trips/`)
      .flush({ end_km: ['Revisá el km.'] }, { status: 400, statusText: 'Bad Request' });

    expect(errors).toEqual([400]);
    backend.expectNone(`${api}/auth/logout/`);
    expect(localStorage.getItem(ACCESS)).toBe('token-nuevo');
    expect(navigate).not.toHaveBeenCalled();
  });

  it('si el reintento también da 401, no entra en un bucle ni cierra la sesión', () => {
    const errors: number[] = [];
    http.get(`${api}/groups/`).subscribe({ error: (e) => errors.push(e.status) });

    backend.expectOne(`${api}/groups/`).flush({}, UNAUTHORIZED);
    backend.expectOne(`${api}/auth/refresh/`).flush({ access: 'token-nuevo', refresh: 'r2' });
    backend.expectOne(`${api}/groups/`).flush({}, UNAUTHORIZED);

    expect(errors).toEqual([401]);
    expect(localStorage.getItem(ACCESS)).toBe('token-nuevo');
    expect(navigate).not.toHaveBeenCalled();
  });

  // 0 (sin red) y 503 se reintentan 3 veces antes de darse por vencidos.
  it.each([
    [0, 3],
    [429, 1],
    [500, 1],
    [503, 3],
  ])(
    'si el refresh falla con %i, la sesión sigue y el error llega a la pantalla',
    (status, tries) => {
      vi.useFakeTimers();
      localStorage.setItem(REFRESH, 'refresh-guardado');
      const errors: number[] = [];
      http.get(`${api}/groups/`).subscribe({ error: (e) => errors.push(e.status) });

      backend.expectOne(`${api}/groups/`).flush({}, UNAUTHORIZED);
      for (let i = 0; i < tries; i++) {
        const refresh = backend.expectOne(`${api}/auth/refresh/`);
        if (status === 0) refresh.error(new ProgressEvent('error'));
        else refresh.flush({}, { status, statusText: 'Error' });
        vi.advanceTimersByTime(5000);
      }

      expect(errors).toEqual([status]);
      backend.expectNone(`${api}/auth/logout/`);
      expect(localStorage.getItem(ACCESS)).toBe('token-viejo');
      expect(localStorage.getItem(REFRESH)).toBe('refresh-guardado');
      expect(navigate).not.toHaveBeenCalled();
    },
  );

  it('cerrar una sesión rechazada es un solo pedido, sin el token viejo', () => {
    http.get(`${api}/groups/`).subscribe({ error: () => undefined });
    backend.expectOne(`${api}/groups/`).flush({}, UNAUTHORIZED);
    backend.expectOne(`${api}/auth/refresh/`).flush({}, UNAUTHORIZED);

    const logout = backend.expectOne(`${api}/auth/logout/`);
    expect(logout.request.headers.has('Authorization')).toBe(false);
    logout.flush({});

    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it.each([
    'login',
    'register',
    'google',
    'refresh',
    'logout',
    'password-reset/request',
    'password-reset/verify',
    'password-reset/confirm',
  ])('/auth/%s/ no manda el token ni intenta renovarlo', (path) => {
    const errors: number[] = [];
    http.post(`${api}/auth/${path}/`, {}).subscribe({ error: (e) => errors.push(e.status) });

    const req = backend.expectOne(`${api}/auth/${path}/`);
    expect(req.request.headers.has('Authorization')).toBe(false);
    expect(req.request.withCredentials).toBe(true);
    req.flush({}, UNAUTHORIZED);

    expect(errors).toEqual([401]);
    expect(localStorage.getItem(ACCESS)).toBe('token-viejo');
    expect(navigate).not.toHaveBeenCalled();
  });

  describe('si el token cambió mientras el pedido estaba en vuelo', () => {
    beforeEach(() => {
      http.get(`${api}/groups/`).subscribe({ error: () => undefined });
      const req = backend.expectOne(`${api}/groups/`);
      localStorage.setItem(ACCESS, 'token-de-otro-pedido');
      req.flush({}, UNAUTHORIZED);
    });

    it('reintenta con el nuevo, sin renovar', () => {
      const retry = backend.expectOne(`${api}/groups/`);
      expect(retry.request.headers.get('Authorization')).toBe('Bearer token-de-otro-pedido');
      retry.flush([]);

      backend.expectNone(`${api}/auth/refresh/`);
    });

    it('si el nuevo tampoco sirve, ahí sí renueva', () => {
      backend.expectOne(`${api}/groups/`).flush({}, UNAUTHORIZED);
      backend.expectOne(`${api}/auth/refresh/`).flush({ access: 'token-nuevo', refresh: 'r2' });

      const retry = backend.expectOne(`${api}/groups/`);
      expect(retry.request.headers.get('Authorization')).toBe('Bearer token-nuevo');
      retry.flush([]);
    });
  });
});
