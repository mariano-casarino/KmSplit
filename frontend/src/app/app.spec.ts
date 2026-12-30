import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, RouterModule, provideRouter } from '@angular/router';
import { Subject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { environment } from '../environments/environment';
import { App } from './app';
import { authGuard } from './core/guards/auth.guard';
import { AuthService } from './core/services/auth.service';

describe('App', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [App, RouterModule.forRoot([])],
      providers: [provideHttpClient()],
    }).compileComponents();
  });

  it('should create the app', () => {
    const fixture = TestBed.createComponent(App);
    expect(fixture.componentInstance).toBeTruthy();
  });

  it('mounts el router-outlet (app raíz)', () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    const compiled = fixture.nativeElement as HTMLElement;
    expect(compiled.querySelector('router-outlet')).not.toBeNull();
  });
});

describe('App: mientras se abre la primera pantalla', () => {
  it('avisa que está cargando, y deja de avisar cuando aparece', async () => {
    const canEnter = new Subject<boolean>();
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideRouter([{ path: '', canActivate: [() => canEnter], children: [] }]),
      ],
    });
    const fixture = TestBed.createComponent(App);
    const text = () => (fixture.nativeElement as HTMLElement).textContent;

    const navigation = TestBed.inject(Router).navigateByUrl('/');
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
    expect(text()).toContain('Cargando...');

    canEnter.next(true);
    canEnter.complete();
    await navigation;
    fixture.detectChanges();
    expect(text()).not.toContain('Cargando...');
  });
});

@Component({ template: 'login' })
class LoginStubComponent {}

@Component({ template: 'pantalla' })
class ScreenStubComponent {}

describe('App: otra pestaña cierra la sesión', () => {
  const authUrl = `${environment.apiUrl}/auth`;
  const SESSION = 'kmsplit_session';
  const ACCESS = 'kmsplit_access_token';
  let http: HttpTestingController;
  let router: Router;
  let auth: AuthService;

  /** JWT de mentira, con dos horas por delante. */
  const access = `x.${btoa(JSON.stringify({ exp: Date.now() / 1000 + 7200 }))}.x`;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([
          { path: 'login', component: LoginStubComponent },
          { path: 'registro', component: ScreenStubComponent },
          { path: 'privada', component: ScreenStubComponent, canActivate: [authGuard] },
        ]),
      ],
    });
    TestBed.createComponent(App);
    http = TestBed.inject(HttpTestingController);
    router = TestBed.inject(Router);
    auth = TestBed.inject(AuthService);
  });

  afterEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  /** Entra y queda en `path`, con el usuario ya cargado. */
  async function enter(path: string, refresh?: string): Promise<void> {
    auth.login({ email: 'ana@mail.com', password: 'x' }).subscribe();
    http.expectOne(`${authUrl}/login/`).flush({ access, ...(refresh && { refresh }) });
    auth.fetchMe().subscribe();
    http.expectOne(`${authUrl}/me/`).flush({ id: 1, name: 'Ana' });
    await router.navigateByUrl(path);
  }

  /** Lo que hace la otra pestaña, y el aviso que manda el navegador a esta. */
  async function otherTab(session: string | null, notify = true): Promise<void> {
    const oldValue = localStorage.getItem(SESSION);
    localStorage.removeItem(ACCESS);
    if (session) localStorage.setItem(SESSION, session);
    else localStorage.removeItem(SESSION);
    if (notify) {
      window.dispatchEvent(
        new StorageEvent('storage', { key: SESSION, oldValue, newValue: session }),
      );
    }
    await new Promise((resolve) => setTimeout(resolve));
  }

  it.each([
    ['tildada', 'rt'],
    ['destildada', undefined],
  ])('%s: esta también se cierra y va al login', async (_, refresh) => {
    await enter('/privada', refresh);

    await otherTab(null);

    expect(router.url).toBe('/login');
    expect(auth.isAuthenticated()).toBe(false);
    expect(auth.getCurrentUser()).toBeNull();
    expect(sessionStorage.length).toBe(0);
    // la otra ya avisó al servidor
    http.expectNone(`${authUrl}/logout/`);
  });

  it('si estaba dormida y se perdió el aviso, se cierra al volver a mirarla', async () => {
    await enter('/privada');
    await otherTab(null, false);
    expect(router.url).toBe('/privada');

    document.dispatchEvent(new Event('visibilitychange'));
    await new Promise((resolve) => setTimeout(resolve));

    expect(router.url).toBe('/login');
    expect(auth.getCurrentUser()).toBeNull();
  });

  it('si en la otra entró alguien más, suelta los datos de antes sin cerrarle la sesión', async () => {
    await enter('/privada');

    await otherTab('sesion-nueva');

    expect(router.url).toBe('/login');
    expect(auth.getCurrentUser()).toBeNull();
    expect(localStorage.getItem(SESSION)).toBe('sesion-nueva');
  });

  it('en una pantalla que no necesita sesión no la mueve de ahí', async () => {
    await enter('/registro');
    await otherTab(null);
    expect(router.url).toBe('/registro');
  });

  it('volver a la pestaña con la sesión abierta no hace nada', async () => {
    await enter('/privada');

    document.dispatchEvent(new Event('visibilitychange'));
    await new Promise((resolve) => setTimeout(resolve));

    expect(router.url).toBe('/privada');
    expect(auth.getCurrentUser()).not.toBeNull();
  });
});
