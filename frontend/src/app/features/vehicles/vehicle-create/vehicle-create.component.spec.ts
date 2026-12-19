import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { describe, expect, it } from 'vitest';

import { VehicleCreateComponent } from './vehicle-create.component';

describe('VehicleCreateComponent', () => {
  it('el km del odómetro abre el teclado numérico (los km son enteros)', async () => {
    await TestBed.configureTestingModule({
      imports: [VehicleCreateComponent],
      providers: [provideHttpClient(), provideHttpClientTesting(), provideRouter([])],
    }).compileComponents();
    const fixture = TestBed.createComponent(VehicleCreateComponent);
    TestBed.inject(HttpTestingController)
      .expectOne((r) => r.url.endsWith('/groups/'))
      .flush([{ id: 7, name: 'Familia', members: [] }]);
    fixture.detectChanges();

    const input = (fixture.nativeElement as HTMLElement).querySelector(
      'input[formControlName="current_km"]',
    );
    expect(input?.getAttribute('inputmode')).toBe('numeric');
  });
});
