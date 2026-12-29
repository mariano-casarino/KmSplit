import { provideHttpClient } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { Router, RouterModule, provideRouter } from '@angular/router';
import { Subject } from 'rxjs';
import { describe, expect, it } from 'vitest';

import { App } from './app';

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
