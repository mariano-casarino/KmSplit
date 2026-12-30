import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { AuthService } from '../../../core/services/auth.service';
import { ForgotPasswordComponent } from './forgot-password.component';

describe('recuperar la contraseña', () => {
  it('manda el email como se escribió: las mayúsculas las resuelve el servidor', () => {
    const auth = {
      requestPasswordReset: vi.fn(() => of({ detail: '' })),
      verifyPasswordResetCode: vi.fn(() => of({ valid: true })),
      confirmPasswordReset: vi.fn(() => of({ detail: '' })),
    };
    TestBed.configureTestingModule({
      imports: [ForgotPasswordComponent],
      providers: [{ provide: AuthService, useValue: auth }],
    });
    const vm = TestBed.createComponent(ForgotPasswordComponent).componentInstance;

    vm.emailForm.setValue({ email: 'Sofia@Test.com' });
    vm.requestCode();
    vm.codeForm.setValue({ code: '123456' });
    vm.verifyCode();
    vm.passwordForm.setValue({ new_password: 'NewPass99!x', confirm_password: 'NewPass99!x' });
    vm.confirmReset();

    for (const sent of Object.values(auth)) {
      expect(sent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ email: 'Sofia@Test.com' }),
      );
    }
  });
});
