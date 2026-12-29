import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { environment } from '../../../environments/environment';
import { authInterceptor } from '../interceptors/auth.interceptor';
import { authGuard } from './auth.guard';

const api = environment.apiUrl;
const ACCESS = 'kmsplit_access_token';
const REFRESH = 'kmsplit_refresh_token';

@Component({ template: 'pantalla privada' })
class PrivateComponent {}

@Component({ template: 'login' })
class LoginStubComponent {}

/** JWT de mentira: el guard solo lee `exp`. */
function jwt(expiresInSeconds: number): string {
  const exp = Math.floor(Date.now() / 1000) + expiresInSeconds;
  return `x.${btoa(JSON.stringify({ exp }))}.x`;
}

describe('authGuard', () => {
  let backend: HttpTestingController;
  let router: Router;
  let harness: RouterTestingHarness;

  beforeEach(async () => {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
        provideRouter([
          { path: 'login', component: LoginStubComponent },
          { path: 'privada', component: PrivateComponent, canActivate: [authGuard] },
        ]),
      ],
    });
    backend = TestBed.inject(HttpTestingController);
    router = TestBed.inject(Router);
    harness = await RouterTestingHarness.create();
  });

  afterEach(() => {
    vi.useRealTimers();
    backend.verify();
    localStorage.clear();
  });

  function screen(): string {
    return harness.fixture.nativeElement.textContent.trim();
  }

  it('sin sesión manda al login', async () => {
    await harness.navigateByUrl('/privada');
    expect(screen()).toBe('login');
  });

  it('con el access vigente deja pasar sin renovar', async () => {
    localStorage.setItem(ACCESS, jwt(7200));
    await harness.navigateByUrl('/privada');
    expect(screen()).toBe('pantalla privada');
  });

  describe('con el access vencido', () => {
    let expired: string;
    let navigation: Promise<unknown>;

    beforeEach(() => {
      vi.useFakeTimers();
      expired = jwt(-60);
      localStorage.setItem(ACCESS, expired);
      localStorage.setItem(REFRESH, 'refresh-guardado');
      navigation = harness.navigateByUrl('/privada');
    });

    it('renueva y deja pasar', async () => {
      await vi.advanceTimersByTimeAsync(0);
      backend.expectOne(`${api}/auth/refresh/`).flush({ access: 'nuevo', refresh: 'r2' });
      await navigation;

      expect(screen()).toBe('pantalla privada');
      expect(localStorage.getItem(ACCESS)).toBe('nuevo');
    });

    it('si el refresh da 401, cierra la sesión y manda al login', async () => {
      await vi.advanceTimersByTimeAsync(0);
      backend
        .expectOne(`${api}/auth/refresh/`)
        .flush({}, { status: 401, statusText: 'Unauthorized' });
      backend.expectOne(`${api}/auth/logout/`).flush({});
      await navigation;
      await vi.advanceTimersByTimeAsync(0);

      expect(router.url).toBe('/login');
      expect(localStorage.getItem(ACCESS)).toBeNull();
    });

    // 0 (sin red) y 503 se reintentan 3 veces antes de darse por vencidos.
    it.each([
      [0, 3],
      [429, 1],
      [500, 1],
      [503, 3],
    ])(
      'si el refresh falla con %i, abre la pantalla y no toca la sesión',
      async (status, tries) => {
        for (let i = 0; i < tries; i++) {
          await vi.advanceTimersByTimeAsync(5000);
          const refresh = backend.expectOne(`${api}/auth/refresh/`);
          if (status === 0) refresh.error(new ProgressEvent('error'));
          else refresh.flush({}, { status, statusText: 'Error' });
        }
        await vi.advanceTimersByTimeAsync(0);
        backend.expectNone(`${api}/auth/logout/`);
        await navigation;

        expect(router.url).toBe('/privada');
        expect(screen()).toBe('pantalla privada');
        expect(localStorage.getItem(ACCESS)).toBe(expired);
        expect(localStorage.getItem(REFRESH)).toBe('refresh-guardado');
      },
    );
  });
});
