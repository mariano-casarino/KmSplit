import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { catchError, map, of } from 'rxjs';

import { AuthService } from '../services/auth.service';
import { SessionResumeService } from '../services/session-resume.service';

/**
 * Guard del login. "/" (la dirección que abre el ícono de la app) y las rutas
 * que no existen también redirigen acá.
 *
 * Con una sesión guardada, en vez del login se va a donde estaba el usuario:
 * directo al último vehículo, sin pedir nada antes (su guard renueva la sesión si
 * hace falta), o a donde digan sus grupos y vehículos. Si no se puede consultar el
 * servidor, al último vehículo guardado. El login se muestra solo si no hay
 * sesión, o si el servidor la rechaza al consultarlo.
 */
export const resumeGuard: CanActivateFn = () => {
  const auth = inject(AuthService);
  const router = inject(Router);
  const sessionResume = inject(SessionResumeService);

  if (!auth.isAuthenticated()) return true;

  const lastVehicle = sessionResume.lastVehicleRoute();
  if (lastVehicle) return router.createUrlTree(lastVehicle);

  return sessionResume.resumeRoute().pipe(
    map((route) => router.createUrlTree(route)),
    // Sin sesión a esta altura, el interceptor ya la cerró: queda el login.
    catchError(() =>
      of(auth.isAuthenticated() ? router.createUrlTree(sessionResume.savedRoute()) : true),
    ),
  );
};
