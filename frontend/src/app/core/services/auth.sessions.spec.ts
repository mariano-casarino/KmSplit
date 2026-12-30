import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { EnvironmentInjector, createEnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { environment } from '../../../environments/environment';
import { fakeLocks } from '../../../testing/fake-locks';
import { AuthService, isSessionRejected } from './auth.service';
import { SessionStore } from './session-store.service';
import { SessionTurns } from './session-turns.service';

const authUrl = `${environment.apiUrl}/auth`;
const ACCESS = 'kmsplit_access_token';
const REFRESH = 'kmsplit_refresh_token';
const SESSION = 'kmsplit_session';

const UNAUTHORIZED = { status: 401, statusText: 'Unauthorized' };
const credentials = { email: 'ana@mail.com', password: 'x' };

/** Deja correr las promesas pendientes (los turnos entre pestañas). */
const settle = () => new Promise((resolve) => setTimeout(resolve));

describe('AuthService: dónde se guarda la sesión y qué pasa entre pestañas', () => {
  let http: HttpTestingController;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    vi.useRealTimers();
    Reflect.deleteProperty(navigator, 'locks');
    localStorage.clear();
    sessionStorage.clear();
    http.verify();
  });

  /** El servicio de otra pestaña: comparte localStorage, no la memoria. */
  function openTab(): AuthService {
    return createEnvironmentInjector(
      [AuthService, SessionStore, SessionTurns],
      TestBed.inject(EnvironmentInjector),
    ).get(AuthService);
  }

  function login(auth: AuthService, tokens: { access: string; refresh?: string }): void {
    auth.login(credentials).subscribe();
    http.expectOne(`${authUrl}/login/`).flush(tokens);
  }

  describe('dónde se guarda', () => {
    it('tildada: access y refresh en localStorage, para todas las pestañas', () => {
      const auth = openTab();
      login(auth, { access: 'at', refresh: 'rt' });

      expect(localStorage.getItem(ACCESS)).toBe('at');
      expect(localStorage.getItem(REFRESH)).toBe('rt');
      expect(sessionStorage.length).toBe(0);
      expect(openTab().accessToken).toBe('at');
    });

    it('destildada: el access queda en esta pestaña y en localStorage no hay tokens', () => {
      const auth = openTab();
      login(auth, { access: 'at' });

      expect(auth.accessToken).toBe('at');
      expect(sessionStorage.getItem(ACCESS)).toBe('at');
      expect(localStorage.getItem(ACCESS)).toBeNull();
      expect(localStorage.getItem(REFRESH)).toBeNull();
      expect(JSON.stringify({ ...localStorage })).not.toContain('at"');
    });

    it('destildada: una pestaña nueva sabe que hay sesión y la renueva con la cookie', () => {
      login(openTab(), { access: 'at' });
      sessionStorage.clear(); // el de la pestaña nueva está vacío
      const tab = openTab();

      expect(tab.isAuthenticated()).toBe(true);
      expect(tab.accessToken).toBeNull();

      tab.refresh().subscribe();
      const renewal = http.expectOne(`${authUrl}/refresh/`);
      expect(renewal.request.body).toEqual({});
      renewal.flush({ access: 'at2' });

      expect(tab.accessToken).toBe('at2');
      expect(localStorage.getItem(ACCESS)).toBeNull();
    });

    it('al entrar de nuevo con la otra opción no queda nada de la anterior', () => {
      const auth = openTab();
      login(auth, { access: 'at', refresh: 'rt' });
      login(auth, { access: 'at2' });
      expect(localStorage.getItem(ACCESS)).toBeNull();
      expect(localStorage.getItem(REFRESH)).toBeNull();
      expect(auth.accessToken).toBe('at2');

      login(auth, { access: 'at3', refresh: 'rt3' });
      expect(sessionStorage.length).toBe(0);
      expect(auth.accessToken).toBe('at3');
    });

    it('cerrar sesión borra todo, también la marca', () => {
      const auth = openTab();
      login(auth, { access: 'at' });

      auth.logout().subscribe();
      http.expectOne(`${authUrl}/logout/`).flush({});

      expect(auth.isAuthenticated()).toBe(false);
      expect(localStorage.getItem(SESSION)).toBeNull();
      expect(sessionStorage.length).toBe(0);
    });

    it('el access de una sesión que otra pestaña cerró o reemplazó ya no se usa', () => {
      const auth = openTab();
      login(auth, { access: 'at' });
      expect(auth.accessToken).toBe('at');

      localStorage.setItem(SESSION, 'otra-sesion');
      expect(auth.accessToken).toBeNull();

      localStorage.removeItem(SESSION);
      expect(auth.accessToken).toBeNull();
      expect(auth.isAuthenticated()).toBe(false);
    });
  });

  describe('dos pestañas a la vez', () => {
    beforeEach(() => {
      fakeLocks();
      localStorage.setItem(SESSION, 'una-sesion');
    });

    it('renuevan de a una, y la segunda usa el refresh que dejó la primera', async () => {
      localStorage.setItem(ACCESS, 'at');
      localStorage.setItem(REFRESH, 'rt');
      const results: string[] = [];
      openTab()
        .refresh()
        .subscribe(({ access }) => results.push(access));
      openTab()
        .refresh()
        .subscribe(({ access }) => results.push(access));

      await settle();
      const first = http.expectOne(`${authUrl}/refresh/`);
      expect(first.request.body).toEqual({ refresh: 'rt' });
      first.flush({ access: 'at2', refresh: 'rt2' });

      await settle();
      const second = http.expectOne(`${authUrl}/refresh/`);
      expect(second.request.body).toEqual({ refresh: 'rt2' });
      second.flush({ access: 'at3', refresh: 'rt3' });

      expect(results).toEqual(['at2', 'at3']);
      expect(localStorage.getItem(REFRESH)).toBe('rt3');
    });

    it('si la primera falla, la segunda igual tiene su turno', async () => {
      localStorage.setItem(REFRESH, 'rt');
      openTab()
        .refresh()
        .subscribe({ error: () => undefined });
      openTab().refresh().subscribe();

      await settle();
      http
        .expectOne(`${authUrl}/refresh/`)
        .flush({}, { status: 500, statusText: 'Internal Server Error' });
      await settle();
      http.expectOne(`${authUrl}/refresh/`).flush({ access: 'at2', refresh: 'rt2' });
    });

    it('si una pestaña congelada no suelta el turno, la otra sigue igual', async () => {
      vi.useFakeTimers();
      localStorage.setItem(REFRESH, 'rt');
      void navigator.locks.request('kmsplit_session', () => new Promise(() => undefined));
      openTab().refresh().subscribe();

      await vi.advanceTimersByTimeAsync(5_000);
      http.expectNone(`${authUrl}/refresh/`);
      await vi.advanceTimersByTimeAsync(10_000);
      http.expectOne(`${authUrl}/refresh/`).flush({ access: 'at2', refresh: 'rt2' });
    });

    it('cerrar sesión mientras otra renueva: espera, y la renovación no la revive', async () => {
      const [one, two] = [openTab(), openTab()];
      one.login(credentials).subscribe();
      await settle();
      http.expectOne(`${authUrl}/login/`).flush({ access: 'at', refresh: 'rt' });
      const errors: unknown[] = [];
      two.refresh().subscribe({ error: (e) => errors.push(e) });
      await settle();
      const renewal = http.expectOne(`${authUrl}/refresh/`);

      one.logout().subscribe();
      await settle();
      // el logout sale después, cuando el navegador ya tiene la cookie nueva
      http.expectNone(`${authUrl}/logout/`);
      renewal.flush({ access: 'at2', refresh: 'rt2' });
      await settle();
      http.expectOne(`${authUrl}/logout/`).flush({});

      expect(errors).toHaveLength(1);
      expect(two.isAuthenticated()).toBe(false);
      expect(localStorage.getItem(REFRESH)).toBeNull();
    });
  });

  describe('cerrar sesión con un refresh en vuelo, en la misma pestaña', () => {
    /** Con la marca, o sin ella: una sesión guardada antes de que existiera. */
    describe.each([
      ['tildada', { access: 'at', refresh: 'rt' }, { access: 'at2', refresh: 'rt2' }, true],
      [
        'tildada, sin marca',
        { access: 'at', refresh: 'rt' },
        { access: 'at2', refresh: 'rt2' },
        false,
      ],
      ['destildada', { access: 'at' }, { access: 'at2' }, true],
    ])('%s', (_, tokens, renewed, marked) => {
      let auth: AuthService;

      beforeEach(() => {
        auth = openTab();
        login(auth, tokens);
        if (!marked) localStorage.removeItem(SESSION);
        auth.refresh().subscribe({ error: () => undefined });
        auth.logout().subscribe();
      });

      it('la sesión se borra al instante y la respuesta que llega después no la revive', () => {
        const renewal = http.expectOne(`${authUrl}/refresh/`);
        expect(auth.isAuthenticated()).toBe(false);

        http.match(`${authUrl}/logout/`).forEach((req) => req.flush({}));
        renewal.flush(renewed);
        http.match(`${authUrl}/logout/`).forEach((req) => req.flush({}));

        expect(auth.isAuthenticated()).toBe(false);
        expect(JSON.stringify({ ...localStorage, ...sessionStorage })).toBe('{}');
      });

      it('el logout espera al refresh e invalida el token que devolvió', () => {
        const renewal = http.expectOne(`${authUrl}/refresh/`);
        http.expectNone(`${authUrl}/logout/`);

        renewal.flush(renewed);

        // destildada no hay refresh en el body: el nuevo ya está en la cookie
        const expected = 'refresh' in renewed ? { refresh: 'rt2' } : {};
        const logout = http.expectOne(`${authUrl}/logout/`);
        expect(logout.request.body).toEqual(expected);
        logout.flush({});
      });

      it('si el refresh falla, el logout sale igual con el que había', () => {
        http
          .expectOne(`${authUrl}/refresh/`)
          .flush({}, { status: 500, statusText: 'Internal Server Error' });

        const logout = http.expectOne(`${authUrl}/logout/`);
        expect(logout.request.body).toEqual('refresh' in tokens ? { refresh: 'rt' } : {});
        logout.flush({});
      });

      it('entrar enseguida con otra cuenta: lo de la anterior no pisa la sesión nueva', () => {
        auth.login({ email: 'sofia@mail.com', password: 'x' }).subscribe();

        // de a uno: así la cookie que queda es la de la cuenta nueva
        const renewal = http.expectOne(`${authUrl}/refresh/`);
        http.expectNone(`${authUrl}/login/`);
        renewal.flush(renewed);
        http.expectNone(`${authUrl}/login/`);
        http.expectOne(`${authUrl}/logout/`).flush({});
        http.expectOne(`${authUrl}/login/`).flush({ access: 'at-sofia', refresh: 'rt-sofia' });

        expect(auth.accessToken).toBe('at-sofia');
        expect(localStorage.getItem(REFRESH)).toBe('rt-sofia');
        expect(sessionStorage.length).toBe(0);

        // y el logout que sigue no arrastra el token de la cuenta anterior
        auth.logout().subscribe();
        const logout = http.expectOne(`${authUrl}/logout/`);
        expect(logout.request.body).toEqual({ refresh: 'rt-sofia' });
        logout.flush({});
      });
    });

    it('con navigator.locks y una red lenta, el orden se mantiene', async () => {
      fakeLocks();
      localStorage.setItem(SESSION, 'una-sesion');
      localStorage.setItem(REFRESH, 'rt');
      vi.useFakeTimers();
      const auth = openTab();
      auth.refresh().subscribe({ error: () => undefined });
      await vi.advanceTimersByTimeAsync(0);
      auth.logout().subscribe();
      auth.login(credentials).subscribe();

      await vi.advanceTimersByTimeAsync(9_000);
      const renewal = http.expectOne(`${authUrl}/refresh/`);
      http.expectNone(`${authUrl}/logout/`);
      http.expectNone(`${authUrl}/login/`);
      renewal.flush({ access: 'at2', refresh: 'rt2' });
      await vi.advanceTimersByTimeAsync(0);
      http.expectOne(`${authUrl}/logout/`).flush({});
      await vi.advanceTimersByTimeAsync(0);
      http.expectOne(`${authUrl}/login/`).flush({ access: 'at3', refresh: 'rt3' });

      expect(auth.accessToken).toBe('at3');
    });

    it('un cambio de contraseña que responde después tampoco la revive', () => {
      const auth = openTab();
      login(auth, { access: 'at', refresh: 'rt' });
      auth
        .changePassword({ current_password: 'a', new_password: 'b', confirm_password: 'b' })
        .subscribe();
      const change = http.expectOne(`${authUrl}/change-password/`);
      auth.logout().subscribe();
      http.expectOne(`${authUrl}/logout/`).flush({});

      change.flush({ detail: 'ok', access: 'at2', refresh: 'rt2' });

      expect(auth.isAuthenticated()).toBe(false);
      expect(localStorage.getItem(REFRESH)).toBeNull();
    });
  });

  describe('con la red colgada: el que espera corta al que no responde', () => {
    const session = { access: 'at', refresh: 'rt' };

    beforeEach(() => vi.useFakeTimers());

    /** Una pestaña con la sesión abierta y un refresh que no contesta. */
    function openTabRenewing(): AuthService {
      const auth = openTab();
      login(auth, session);
      auth.refresh().subscribe({ error: () => undefined });
      return auth;
    }

    it('cerrar sesión le da 10 s al refresh, lo aborta y avisa al servidor', () => {
      const auth = openTabRenewing();
      const renewal = http.expectOne(`${authUrl}/refresh/`);
      auth.logout().subscribe();

      vi.advanceTimersByTime(9_900);
      expect(renewal.cancelled).toBe(false);
      http.expectNone(`${authUrl}/logout/`);

      vi.advanceTimersByTime(200);
      // abortado, no solo ignorado: su respuesta ya no puede tocar la cookie
      expect(renewal.cancelled).toBe(true);
      const logout = http.expectOne(`${authUrl}/logout/`);
      expect(logout.request.body).toEqual({ refresh: 'rt' });
      logout.flush({});
      expect(auth.isAuthenticated()).toBe(false);
    });

    it('los 10 s corren desde que alguien espera, no desde que salió el refresh', () => {
      const auth = openTabRenewing();
      const renewal = http.expectOne(`${authUrl}/refresh/`);

      vi.advanceTimersByTime(60_000);
      expect(renewal.cancelled).toBe(false); // sin nadie esperando no hay tope
      auth.logout().subscribe();
      vi.advanceTimersByTime(9_900);
      expect(renewal.cancelled).toBe(false);

      renewal.flush({ access: 'at2', refresh: 'rt2' });
      const logout = http.expectOne(`${authUrl}/logout/`);
      expect(logout.request.body).toEqual({ refresh: 'rt2' });
      logout.flush({});
    });

    it('un logout que no contesta se aborta a los 10 s', () => {
      const auth = openTab();
      login(auth, session);
      let done = false;
      auth.logout().subscribe({ complete: () => (done = true) });
      const logout = http.expectOne(`${authUrl}/logout/`);

      vi.advanceTimersByTime(9_900);
      expect(logout.cancelled).toBe(false);
      vi.advanceTimersByTime(200);
      expect(logout.cancelled).toBe(true);
      expect(done).toBe(true);

      // el login que viene después no espera nada
      login(auth, { access: 'at-sofia', refresh: 'rt-sofia' });
      expect(auth.accessToken).toBe('at-sofia');
    });

    it('sin que conteste ninguno, el login con otra cuenta igual tiene su turno', () => {
      const auth = openTabRenewing();
      const renewal = http.expectOne(`${authUrl}/refresh/`);
      auth.logout().subscribe();
      auth.login({ email: 'sofia@mail.com', password: 'x' }).subscribe();

      vi.advanceTimersByTime(10_100);
      const logout = http.expectOne(`${authUrl}/logout/`);
      http.expectNone(`${authUrl}/login/`);
      vi.advanceTimersByTime(10_100);

      expect(renewal.cancelled).toBe(true);
      expect(logout.cancelled).toBe(true);
      http.expectOne(`${authUrl}/login/`).flush({ access: 'at-sofia', refresh: 'rt-sofia' });
      expect(auth.accessToken).toBe('at-sofia');
      expect(localStorage.getItem(REFRESH)).toBe('rt-sofia');
    });

    it('si la que no contesta es la renovación de otra pestaña, también se aborta', async () => {
      fakeLocks();
      localStorage.setItem(SESSION, 'una-sesion');
      localStorage.setItem(REFRESH, 'rt');
      const [one, two] = [openTab(), openTab()];
      two.refresh().subscribe({ error: () => undefined });
      await vi.advanceTimersByTimeAsync(0);
      const renewal = http.expectOne(`${authUrl}/refresh/`);

      one.logout().subscribe();
      two.forgetSession(); // lo que hace app.ts al enterarse
      await vi.advanceTimersByTimeAsync(9_900);
      expect(renewal.cancelled).toBe(false);
      await vi.advanceTimersByTimeAsync(200);

      expect(renewal.cancelled).toBe(true);
      http.expectOne(`${authUrl}/logout/`).flush({});
    });
  });

  it('sin navigator.locks: un 401 del refresh que otra pestaña ya renovó no cierra nada', () => {
    localStorage.setItem(ACCESS, 'at');
    localStorage.setItem(REFRESH, 'rt');
    const results: string[] = [];
    openTab()
      .refresh()
      .subscribe(({ access }) => results.push(access));
    const renewal = http.expectOne(`${authUrl}/refresh/`);

    localStorage.setItem(ACCESS, 'at-de-la-otra');
    localStorage.setItem(REFRESH, 'rt-de-la-otra');
    renewal.flush({}, UNAUTHORIZED);

    expect(results).toEqual(['at-de-la-otra']);
    expect(localStorage.getItem(REFRESH)).toBe('rt-de-la-otra');
  });

  it('un 401 de la sesión anterior no cierra la que abrió otra pestaña', () => {
    localStorage.setItem(SESSION, 'la-de-antes');
    localStorage.setItem(ACCESS, 'at');
    const errors: unknown[] = [];
    openTab()
      .refresh()
      .subscribe({ error: (e) => errors.push(e) });
    const renewal = http.expectOne(`${authUrl}/refresh/`);

    login(openTab(), { access: 'at-nuevo' });
    sessionStorage.clear(); // el access nuevo está en la otra pestaña
    const opened = localStorage.getItem(SESSION);
    renewal.flush({}, UNAUTHORIZED);

    // no es "sesión rechazada", que es lo que hace cerrarla
    expect(errors).toHaveLength(1);
    expect(isSessionRejected(errors[0])).toBe(false);
    expect(localStorage.getItem(SESSION)).toBe(opened);
  });

  it('refresh() termina aunque quien lo pidió se haya ido', () => {
    localStorage.setItem(REFRESH, 'rt');
    const auth = openTab();
    auth.refresh().subscribe().unsubscribe();

    // cortarlo dejaría al navegador con un refresh que el servidor ya invalidó
    const renewal = http.expectOne(`${authUrl}/refresh/`);
    expect(renewal.cancelled).toBe(false);
    renewal.flush({ access: 'at2', refresh: 'rt2' });
    expect(localStorage.getItem(REFRESH)).toBe('rt2');
  });
});
