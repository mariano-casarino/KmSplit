import { Location } from '@angular/common';
import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { environment } from '../environments/environment';
import { App } from './app';
import { routes } from './app.routes';
import { authInterceptor } from './core/interceptors/auth.interceptor';
import { AuthService } from './core/services/auth.service';

const authUrl = `${environment.apiUrl}/auth`;
const ACCESS = 'kmsplit_access_token';
const REFRESH = 'kmsplit_refresh_token';
const SESSION = 'kmsplit_session';

/** JWT de mentira, con dos horas por delante. */
const access = `x.${btoa(JSON.stringify({ exp: Date.now() / 1000 + 7200 }))}.x`;

/** iOS no borra la cookie de la sesión al cerrar la app instalada, pero sí el
 *  sessionStorage. Cada test abre la app con lo que quedó guardado. */
describe('App instalada en iPhone: "Mantener sesión iniciada" destildado', () => {
  let http: HttpTestingController;
  let fixture: ComponentFixture<App>;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    standalone(true);
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
        provideRouter(routes),
      ],
    });
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    Reflect.deleteProperty(navigator, 'standalone');
    localStorage.clear();
    sessionStorage.clear();
  });

  /** Lo que dice Safari en iOS: true en la app instalada, false en una pestaña.
   *  En los demás navegadores no existe. */
  function standalone(value: boolean | undefined): void {
    if (value === undefined) Reflect.deleteProperty(navigator, 'standalone');
    else Object.defineProperty(navigator, 'standalone', { value, configurable: true });
  }

  /** Abre la app en `path`, sin contestar ningún pedido. */
  async function open(path: string): Promise<void> {
    TestBed.inject(Location).go(path);
    fixture = TestBed.createComponent(App);
    TestBed.inject(Router).initialNavigation();
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    fixture.detectChanges();
  }

  const text = () => (fixture.nativeElement as HTMLElement).textContent;
  const isLogout = (r: { url: string }) => r.url === `${authUrl}/logout/`;
  const isRefresh = (r: { url: string }) => r.url === `${authUrl}/refresh/`;

  it.each(['/', '/login', '/vehiculo/3', '/vehiculo/3/resumen/pagos'])(
    'al abrirla de nuevo en %s cierra la sesión y muestra el login, sin esperar la respuesta',
    async (path) => {
      localStorage.setItem(SESSION, 'una-sesion');
      await open(path);

      // sigue sin contestar
      const logout = http.expectOne(isLogout);
      expect(logout.request.withCredentials).toBe(true); // la cookie que hay que invalidar
      expect(TestBed.inject(Router).url).toBe('/login');
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(text()).toContain('Mantener sesión iniciada');
      });
      expect(localStorage.getItem(SESSION)).toBeNull();
      http.verify(); // ni refresh, ni grupos, ni vehículos
    },
  );

  it('sin conexión también muestra el login, y no insiste', async () => {
    localStorage.setItem(SESSION, 'una-sesion');
    await open('/');
    http.expectOne(isLogout).error(new ProgressEvent('error'));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(TestBed.inject(Router).url).toBe('/login');
    http.verify();
  });

  it('se puede entrar enseguida: el login espera a que termine ese cierre', async () => {
    localStorage.setItem(SESSION, 'una-sesion');
    await open('/');
    const auth = TestBed.inject(AuthService);
    auth.login({ email: 'ana@mail.com', password: 'x', remember: false }).subscribe();

    const logout = http.expectOne(isLogout);
    http.expectNone(`${authUrl}/login/`);
    logout.flush({});
    await new Promise((resolve) => setTimeout(resolve));
    http.expectOne(`${authUrl}/login/`).flush({ access });

    expect(auth.accessToken).toBe(access);
    expect(auth.isAuthenticated()).toBe(true);
  });

  describe('no cierra la sesión', () => {
    it.each([
      ['en una pestaña de Safari', false],
      ['en Android o en la compu', undefined],
    ])('%s: una pestaña nueva la renueva con la cookie', async (_, value) => {
      standalone(value);
      localStorage.setItem(SESSION, 'una-sesion');
      await open('/vehiculo/3');

      http.expectOne(isRefresh);
      http.expectNone(isLogout);
      expect(localStorage.getItem(SESSION)).toBe('una-sesion');
    });

    it('al recargar dentro de la app: el sessionStorage sigue', async () => {
      localStorage.setItem(SESSION, 'una-sesion');
      sessionStorage.setItem(SESSION, 'una-sesion');
      sessionStorage.setItem(ACCESS, access);
      await open('/vehiculo/3');

      await vi.waitFor(() => expect(TestBed.inject(Router).url).toBe('/vehiculo/3'));
      http.expectNone(isLogout);
      http.expectNone(isRefresh);
      expect(TestBed.inject(AuthService).accessToken).toBe(access);
    });

    it.each([
      ['los dos tokens', [ACCESS, REFRESH]],
      ['solo el refresh', [REFRESH]],
      ['solo el access', [ACCESS]],
    ])('con la opción tildada (%s en localStorage)', async (_, keys) => {
      localStorage.setItem(SESSION, 'una-sesion');
      keys.forEach((key) => localStorage.setItem(key, access));
      await open('/vehiculo/3');

      http.expectNone(isLogout);
      expect(localStorage.getItem(SESSION)).toBe('una-sesion');
      keys.forEach((key) => expect(localStorage.getItem(key)).toBe(access));
    });

    // Se abre en otra ventana, con el sessionStorage vacío y el localStorage de la app.
    it('en la vuelta del login con Google', async () => {
      localStorage.setItem(SESSION, 'una-sesion');
      await open('/google/auth#id_token=x.y.z');

      http.expectNone(isLogout);
      expect(localStorage.getItem(SESSION)).toBe('una-sesion');
      expect(text()).toContain('Procesando el inicio de sesión con Google');
    });

    it('si no había sesión: muestra el login sin pedidos', async () => {
      await open('/');
      expect(TestBed.inject(Router).url).toBe('/login');
      http.verify();
    });
  });
});
