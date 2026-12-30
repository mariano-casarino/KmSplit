import { Location } from '@angular/common';
import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { NavigationEnd, Router, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { environment } from '../environments/environment';
import { routes } from './app.routes';
import { authInterceptor } from './core/interceptors/auth.interceptor';

const api = environment.apiUrl;
const ACCESS = 'kmsplit_access_token';
const REFRESH = 'kmsplit_refresh_token';
const ACTIVE_GROUP = 'kmsplit_active_group';
const LAST_VEHICLE = 'kmsplit_last_vehicle';
const SESSION = 'kmsplit_session';

type Reply = { body?: object; status?: number; pending?: boolean };

/** JWT de mentira: el frontend solo lee `exp`. */
function jwt(expiresInSeconds: number): string {
  const exp = Math.floor(Date.now() / 1000) + expiresInSeconds;
  return `x.${btoa(JSON.stringify({ exp }))}.x`;
}

describe('Rutas de entrada ("/", "/login" y las que no existen)', () => {
  let http: HttpTestingController;
  let harness: RouterTestingHarness;
  /** Pantallas a las que se llegó, en orden. */
  let screens: string[];
  /** Pedidos a la API, en orden. */
  let requests: string[];

  beforeEach(async () => {
    localStorage.clear();
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
        provideRouter(routes),
      ],
    });
    http = TestBed.inject(HttpTestingController);
    screens = [];
    requests = [];
    TestBed.inject(Router).events.subscribe((event) => {
      if (event instanceof NavigationEnd) screens.push(event.urlAfterRedirects);
    });
    harness = await RouterTestingHarness.create();
  });

  afterEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  /** Abre `path` y contesta los pedidos según `replies` hasta que no pasa nada
   *  más. Lo que no está en `replies` falla como sin conexión. */
  async function open(path: string, replies: Record<string, Reply> = {}): Promise<void> {
    void harness.navigateByUrl(path);
    let quietTurns = 0;
    while (quietTurns < 15) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      const pending = http.match(() => true).filter((req) => !req.cancelled);
      quietTurns = pending.length || screens.length === 0 ? 0 : quietTurns + 1;
      for (const req of pending) {
        const url = req.request.url.replace(api, '');
        // el contador de la campana no es parte de lo que se prueba
        if (url.startsWith('/notifications/')) {
          req.flush({ count: 0 });
          continue;
        }
        requests.push(url);
        const reply = replies[url];
        if (!reply) req.error(new ProgressEvent('error'));
        else if (!reply.pending) {
          req.flush(reply.body ?? {}, { status: reply.status ?? 200, statusText: 'x' });
        }
      }
    }
  }

  function saveSession(expiresInSeconds = 7200): void {
    localStorage.setItem(ACCESS, jwt(expiresInSeconds));
    localStorage.setItem(REFRESH, 'refresh-guardado');
  }

  const ENTRIES = ['/', '/login', '/una-ruta-que-no-existe'];

  it.each(ENTRIES)('%s sin sesión muestra el login, sin pedidos', async (path) => {
    await open(path);

    expect(screens).toEqual(['/login']);
    expect(requests).toEqual([]);
  });

  it.each(ENTRIES)('%s con sesión va al último vehículo sin pasar por el login', async (path) => {
    saveSession();
    localStorage.setItem(ACTIVE_GROUP, '7');
    localStorage.setItem(LAST_VEHICLE, '3');

    await open(path, {
      '/groups/': { body: [{ id: 7, name: 'Familia', members: [] }] },
      '/vehicles/': { body: [{ id: 3, group: 7, name: 'Gol' }] },
    });

    expect(screens).toEqual(['/vehiculo/3']);
  });

  it('con sesión y sin grupos va a crear uno', async () => {
    saveSession();

    await open('/', { '/groups/': { body: [] } });

    expect(screens).toEqual(['/grupos/nuevo']);
  });

  it.each([
    ['sin conexión', undefined],
    ['con un 500', { status: 500 }],
    ['con un 429', { status: 429 }],
  ])('%s va al último vehículo guardado y no toca nada', async (_, groups) => {
    saveSession();
    localStorage.setItem(ACTIVE_GROUP, '7');
    localStorage.setItem(LAST_VEHICLE, '3');

    await open('/', groups ? { '/groups/': groups } : {});

    expect(screens).toEqual(['/vehiculo/3']);
    expect(localStorage.getItem(REFRESH)).toBe('refresh-guardado');
    expect(localStorage.getItem(ACTIVE_GROUP)).toBe('7');
    expect(localStorage.getItem(LAST_VEHICLE)).toBe('3');
  });

  it('sin conexión y sin un vehículo guardado va al selector de grupos', async () => {
    saveSession();

    await open('/');

    expect(screens).toEqual(['/grupos/selector']);
  });

  describe.each([
    ['vigente pero rechazado', 7200],
    ['vencido', -60],
  ])('sesión rechazada, con el access %s', (_, expiresIn) => {
    it.each(ENTRIES)('%s termina en el login con un solo salto', async (path) => {
      saveSession(expiresIn);
      localStorage.setItem(LAST_VEHICLE, '3');

      await open(path, {
        '/groups/': { status: 401 },
        '/auth/refresh/': { status: 401 },
        // el servidor todavía no contestó: la sesión local ya no puede estar
        '/auth/logout/': { pending: true },
      });

      expect(screens).toEqual(['/login']);
      expect(requests).toEqual(['/groups/', '/auth/refresh/', '/auth/logout/']);
      expect(localStorage.getItem(ACCESS)).toBeNull();
      expect(localStorage.getItem(REFRESH)).toBeNull();
    });
  });

  describe('pestaña nueva con la sesión destildada: solo está la cookie', () => {
    const VEHICLES = {
      '/groups/': { body: [{ id: 7, name: 'Familia', members: [] }] },
      '/vehicles/': { body: [{ id: 3, group: 7, name: 'Gol' }] },
    };

    beforeEach(() => {
      localStorage.setItem(SESSION, 'una-sesion');
      localStorage.setItem(ACTIVE_GROUP, '7');
      localStorage.setItem(LAST_VEHICLE, '3');
    });

    it.each(ENTRIES)('%s renueva primero y va al último vehículo', async (path) => {
      await open(path, { '/auth/refresh/': { body: { access: jwt(7200) } }, ...VEHICLES });

      expect(screens).toEqual(['/vehiculo/3']);
      expect(requests.slice(0, 3)).toEqual(['/auth/refresh/', '/groups/', '/vehicles/']);
      expect(requests.filter((url) => url === '/auth/refresh/')).toHaveLength(1);
      expect(localStorage.getItem(ACCESS)).toBeNull();
    });

    it('si la cookie ya no está (se cerró el navegador), termina en el login', async () => {
      await open('/', { '/auth/refresh/': { status: 401 }, '/auth/logout/': {} });

      expect(screens).toEqual(['/login']);
      expect(requests).toEqual(['/auth/refresh/', '/auth/logout/']);
      expect(localStorage.getItem(SESSION)).toBeNull();
    });

    it('si no se puede renovar por otra cosa, muestra el último vehículo', async () => {
      await open('/', { '/auth/refresh/': { status: 500 } });

      expect(screens).toEqual(['/vehiculo/3']);
      expect(localStorage.getItem(SESSION)).toBe('una-sesion');
    });
  });

  it('sesión rechazada: el login reemplaza la entrada del historial', async () => {
    saveSession();
    const addEntry = vi.spyOn(TestBed.inject(Location), 'go');

    await open('/', {
      '/groups/': { status: 401 },
      '/auth/refresh/': { status: 401 },
      '/auth/logout/': {},
    });

    expect(screens).toEqual(['/login']);
    expect(addEntry).not.toHaveBeenCalled();
  });

  it('sesión rechazada al abrir una pantalla: un solo salto al login', async () => {
    saveSession(-60);

    await open('/vehiculo/3', {
      '/auth/refresh/': { status: 401 },
      '/auth/logout/': { pending: true },
    });

    expect(screens).toEqual(['/login']);
    expect(requests).toEqual(['/auth/refresh/', '/auth/logout/']);
  });

  it.each(['/registro', '/recuperar-contrasena', '/google/auth'])(
    '%s se abre igual con sesión',
    async (path) => {
      saveSession();

      await open(path);

      expect(screens[0]).toBe(path);
      expect(requests).toEqual([]);
    },
  );
});
