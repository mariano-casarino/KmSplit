import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { environment } from '../../../environments/environment';
import { ProfileComponent } from './profile.component';

const authUrl = `${environment.apiUrl}/auth`;

@Component({ template: 'login' })
class LoginStub {}

describe('ProfileComponent: cerrar sesión', () => {
  let http: HttpTestingController;
  let harness: RouterTestingHarness;

  beforeEach(async () => {
    localStorage.clear();
    sessionStorage.clear();
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([
          { path: 'perfil', component: ProfileComponent },
          { path: 'login', component: LoginStub },
        ]),
      ],
    });
    http = TestBed.inject(HttpTestingController);
    localStorage.setItem('kmsplit_access_token', 'at');
    localStorage.setItem('kmsplit_refresh_token', 'rt');

    harness = await RouterTestingHarness.create('/perfil');
    http.expectOne(`${authUrl}/me/`).flush({ id: 1, name: 'Ana', first_name: '', last_name: '' });
    harness.detectChanges();
  });

  afterEach(() => {
    localStorage.clear();
    http.verify();
  });

  function click(selector: string): void {
    const buttons = harness.routeNativeElement!.parentElement!.querySelectorAll(selector);
    (buttons[buttons.length - 1] as HTMLButtonElement).click();
    harness.detectChanges();
  }

  it('va al login sin esperar al servidor, y el aviso sigue por detrás', async () => {
    click('app-danger-button button');
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('app-confirm-dialog button')];
    buttons.find((button) => button.textContent!.includes('Cerrar sesión'))!.click();
    await harness.fixture.whenStable();

    expect(TestBed.inject(Router).url).toBe('/login');
    expect(localStorage.length).toBe(0);
    const logout = http.expectOne(`${authUrl}/logout/`);
    expect(logout.cancelled).toBe(false);
    expect(logout.request.body).toEqual({ refresh: 'rt' });
    logout.flush({});
  });
});
