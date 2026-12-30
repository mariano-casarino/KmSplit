import { HttpErrorResponse, HttpEvent, HttpInterceptorFn, HttpRequest } from '@angular/common/http';
import { inject } from '@angular/core';
import { Router } from '@angular/router';
import { Observable, catchError, switchMap, throwError } from 'rxjs';

import { AuthService, isSessionRejected } from '../services/auth.service';

/** Endpoints que no usan el access token. Mandarles uno vencido alcanza para
 *  que el backend los rechace con 401, y renovarlo ahí no tiene sentido. */
const PUBLIC_ENDPOINTS = [
  '/auth/login/',
  '/auth/register/',
  '/auth/google/',
  '/auth/refresh/',
  '/auth/logout/',
  '/auth/password-reset/',
];

/**
 * Agrega "withCredentials: true" a TODOS los pedidos, que es lo que hace que el
 * navegador mande la cookie httpOnly del refresh token a /auth/, y
 * "Authorization: Bearer <token>" a los que necesitan sesión.
 *
 * Si el backend responde 401 (access token vencido), renueva con /auth/refresh/
 * y repite el pedido original una vez. La sesión se cierra solo si el refresh
 * responde 401. Cualquier otro error, del refresh (sin red, 5xx, 429) o del
 * pedido repetido, le llega a la pantalla y la sesión sigue.
 */
export const authInterceptor: HttpInterceptorFn = (req, next) => {
  const auth = inject(AuthService);
  const router = inject(Router);

  if (PUBLIC_ENDPOINTS.some((path) => req.url.includes(path))) {
    return next(req.clone({ withCredentials: true }));
  }

  const send = (token: string | null): Observable<HttpEvent<unknown>> =>
    next(withToken(req, token));

  const renewAndSend = (): Observable<HttpEvent<unknown>> =>
    auth.refresh().pipe(
      // Antes del switchMap a propósito: acá solo llegan errores del refresh.
      catchError((error: unknown) => {
        if (isSessionRejected(error)) {
          auth.logout().subscribe();
          // Reemplaza la entrada: "atrás" no vuelve a una pantalla sin sesión.
          router.navigate(['/login'], { replaceUrl: true });
        }
        return throwError(() => error);
      }),
      switchMap(({ access }) => send(access)),
    );

  const sentToken = auth.accessToken;

  // Pestaña nueva con la sesión destildada: el access se pide con la cookie.
  if (!sentToken && auth.isAuthenticated()) return renewAndSend();

  return send(sentToken).pipe(
    catchError((error: HttpErrorResponse) => {
      if (error.status !== 401) return throwError(() => error);

      // Otro pedido cambió el token mientras este estaba en vuelo: alcanza con
      // repetirlo con el nuevo.
      const currentToken = auth.accessToken;
      if (currentToken && currentToken !== sentToken) {
        return send(currentToken).pipe(
          catchError((retryError: HttpErrorResponse) =>
            retryError.status === 401 ? renewAndSend() : throwError(() => retryError),
          ),
        );
      }

      return renewAndSend();
    }),
  );
};

function withToken(req: HttpRequest<unknown>, token: string | null): HttpRequest<unknown> {
  return req.clone({
    withCredentials: true,
    setHeaders: token ? { Authorization: `Bearer ${token}` } : {},
  });
}
