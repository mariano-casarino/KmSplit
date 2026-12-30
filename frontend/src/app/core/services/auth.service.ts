import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import {
  BehaviorSubject,
  Observable,
  catchError,
  finalize,
  of,
  shareReplay,
  switchMap,
  tap,
  throwError,
  timeout,
} from 'rxjs';

import { environment } from '../../../environments/environment';
import {
  AccessTokenResponse,
  ChangePasswordRequest,
  ChangePasswordResponse,
  GoogleLoginRequest,
  LoginRequest,
  PasswordResetConfirmRequest,
  PasswordResetRequest,
  PasswordResetVerifyRequest,
  ProfileUpdateRequest,
  RegisterRequest,
} from '../models/auth.model';
import { User } from '../models/user.model';
import { retryTransient } from '../../shared/utils/retry-transient.util';
import { GroupService } from './group.service';
import { SessionStore } from './session-store.service';
import { MAX_WAIT_MS, SessionTurns } from './session-turns.service';
import { TripService } from './trip.service';
import { VehicleService } from './vehicle.service';

/** El servidor rechazó la sesión. Solo un 401 del refresh lo dice: sin red, con
 *  un 5xx o un 429 no se sabe, y cerrarla obligaría a entrar de nuevo. */
export function isSessionRejected(refreshError: unknown): boolean {
  return refreshError instanceof HttpErrorResponse && refreshError.status === 401;
}

@Injectable({ providedIn: 'root' })
export class AuthService {
  private http = inject(HttpClient);
  private baseUrl = `${environment.apiUrl}/auth`;
  private groupService = inject(GroupService);
  private vehicleService = inject(VehicleService);
  private tripService = inject(TripService);
  private session = inject(SessionStore);
  private turns = inject(SessionTurns);

  private currentUserSubject = new BehaviorSubject<User | null>(null);
  currentUser$ = this.currentUserSubject.asObservable();

  /** Refresco compartido: si ya hay uno en vuelo (petición http que no recibió respuesta),
      todos los llamadores (interceptor ante varios 401 paralelos, guard, etc.) esperan el mismo.
   *  Evita que la rotación invalide tokens entre sí y cierre la sesión. */
  private refreshRequest: Observable<AccessTokenResponse> | null = null;

  /** El logout que todavía no salió, con el refresh que tiene que invalidar. */
  private closing: { refresh: string | null } | null = null;

  /** fetchMe() compartido: evita disparar /auth/me en cada pantalla cuando
   *  ya está en vuelo (varios componentes montando a la vez). */
  private fetchMeRequest: Observable<User> | null = null;

  /** Cache simple para usuarios por ID (evita requests repetidos). */
  private userCache = new Map<number, User>();

  get accessToken(): string | null {
    return this.session.accessToken;
  }

  isAuthenticated(): boolean {
    return this.session.exists();
  }

  /** True si el access token sigue vigente por al menos ~30 min.
   *  Sirve para evitar refrescar en cada navegación (el refresh rota el
   *  token y dispara escrituras de cookie). */
  isAccessTokenFresh(): boolean {
    const token = this.accessToken;
    if (!token) return false;
    try {
      const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
      const expiresInMs = (payload.exp as number) * 1000 - Date.now();
      return expiresInMs > 30 * 60 * 1000;
    } catch {
      return false;
    }
  }

  getCurrentUser(): User | null {
    return this.currentUserSubject.getValue();
  }

  login(payload: LoginRequest): Observable<AccessTokenResponse> {
    return this.openSession('login', payload);
  }

  register(payload: RegisterRequest): Observable<User> {
    return this.http.post<User>(`${this.baseUrl}/register/`, payload);
  }

  /**
   * POST /auth/google/ — inicia sesión con el id_token de Google Sign-In.
   * El backend vincula por email: si la cuenta ya existe entra a esa misma
   * cuenta y, si no es tuya una foto propia, sincroniza la de Google.
   * Devuelve el mismo par access+refresh que el login normal.
   */
  googleLogin(payload: GoogleLoginRequest): Observable<AccessTokenResponse> {
    return this.openSession('google', payload);
  }

  private openSession(path: string, payload: object): Observable<AccessTokenResponse> {
    return this.turns
      .run(() => this.http.post<AccessTokenResponse>(`${this.baseUrl}/${path}/`, payload))
      .pipe(
        tap((tokens) => {
          this.session.open(tokens);
          this.clearSessionCaches();
        }),
      );
  }

  /**
   * Devuelve el usuario actual. Solo hace GET /auth/me cuando hace falta:
   * reutiliza el usuario cacheado mientras la sesión esté activa y comparte
   * una sola request si varios componentes lo piden a la vez.
   */
  fetchMe(): Observable<User> {
    const cached = this.currentUserSubject.getValue();
    if (cached && this.isAuthenticated()) {
      return of(cached);
    }
    // Comparte la request en vuelo: si varios componentes montan a la vez
    // (guards, headers, vistas), todos esperan el mismo /auth/me.
    if (!this.fetchMeRequest) {
      this.fetchMeRequest = this.http.get<User>(`${this.baseUrl}/me/`).pipe(
        tap((user) => this.currentUserSubject.next(user)),
        finalize(() => (this.fetchMeRequest = null)),
        shareReplay({ bufferSize: 1, refCount: true }),
      );
    }
    return this.fetchMeRequest;
  }

  /** Obtiene un usuario por ID (usa cache simple para evitar requests repetidos). */
  getUserById(id: number): Observable<User> {
    const cached = this.userCache.get(id);
    if (cached) {
      return of(cached);
    }
    return this.http
      .get<User>(`${this.baseUrl}/users/${id}/`)
      .pipe(tap((user) => this.userCache.set(id, user)));
  }

  /** Renueva la sesión con la cookie httpOnly o, si falta (iOS PWA), con el
   *  refresh guardado, que viaja en el body.
   *
   *  La comparten todos los que la piden a la vez en esta pestaña, y las demás
   *  pestañas esperan su turno. No se corta si quien la pidió se va: el servidor
   *  ya habría invalidado el refresh que el navegador sigue teniendo. */
  refresh(): Observable<AccessTokenResponse> {
    if (!this.refreshRequest) {
      const version = this.session.version;
      this.refreshRequest = this.turns
        .run(() => this.renew(version))
        .pipe(
          finalize(() => (this.refreshRequest = null)),
          shareReplay({ bufferSize: 1, refCount: false }),
        );
    }
    return this.refreshRequest;
  }

  /** `version`: la de la sesión al pedir la renovación. Si mientras tanto se cerró,
   *  o se entró con otra, la respuesta ya no cuenta, sea cual sea. */
  private renew(version: string): Observable<AccessTokenResponse> {
    const isOpen = () => this.session.version === version;
    const closed = throwError(() => new Error('La sesión se cerró mientras se renovaba.'));
    if (!isOpen()) return closed;

    const { accessToken: previousAccess, refreshToken: stored } = this.session;
    return this.http
      .post<AccessTokenResponse>(`${this.baseUrl}/refresh/`, stored ? { refresh: stored } : {})
      .pipe(
        retryTransient(3),
        switchMap((tokens) => {
          if (!isOpen()) {
            // el logout que espera su turno tiene que invalidar este, no el anterior
            if (this.closing && tokens.refresh) this.closing.refresh = tokens.refresh;
            return closed;
          }
          this.session.save(tokens);
          return of(tokens);
        }),
        catchError((error: unknown) => {
          if (!isSessionRejected(error)) return throwError(() => error);
          if (!isOpen()) return closed;
          // El rechazado era un refresh viejo si, mientras tanto, otro pedido (un
          // cambio de contraseña, otra pestaña) dejó tokens nuevos.
          const access = this.session.accessToken;
          return access && access !== previousAccess ? of({ access }) : throwError(() => error);
        }),
      );
  }

  /** Cierra la sesión. Lo local se borra ya, sin esperar la respuesta: el login
   *  reanuda la sesión que encuentre guardada, y volvería a entrar con esta.
   *
   *  Al servidor se le avisa cuando termina la renovación que hubiera en vuelo,
   *  para invalidar el refresh que quede vigente. Viaja en el body por si falta
   *  la cookie (iOS PWA). El aviso tiene un tope: sin él, uno que no contesta
   *  trabaría el próximo inicio de sesión. */
  logout(): Observable<unknown> {
    const closing = { refresh: this.session.refreshToken };
    this.closing = closing;
    this.clearLocalSession();

    return this.turns
      .run(() => {
        this.closing = null;
        const { refresh } = closing;
        return this.http
          .post(`${this.baseUrl}/logout/`, refresh ? { refresh } : {})
          .pipe(timeout(MAX_WAIT_MS));
      })
      .pipe(catchError(() => of(null)));
  }

  /** Otra pestaña cerró la sesión: esta suelta lo suyo, sin avisar al servidor
   *  ni tocar lo que haya guardado la otra. */
  forgetSession(): void {
    this.turns.awaitedElsewhere();
    this.session.clearTab();
    this.currentUserSubject.next(null);
    this.clearSessionCaches();
  }

  requestPasswordReset(payload: PasswordResetRequest): Observable<{ detail: string }> {
    return this.http.post<{ detail: string }>(`${this.baseUrl}/password-reset/request/`, payload);
  }

  verifyPasswordResetCode(payload: PasswordResetVerifyRequest): Observable<{ valid: boolean }> {
    return this.http.post<{ valid: boolean }>(`${this.baseUrl}/password-reset/verify/`, payload);
  }

  /** El cambio cierra todas las sesiones de la cuenta: la que hubiera guardada
   *  en este navegador también se borra. */
  confirmPasswordReset(payload: PasswordResetConfirmRequest): Observable<{ detail: string }> {
    return this.http
      .post<{ detail: string }>(`${this.baseUrl}/password-reset/confirm/`, payload)
      .pipe(tap(() => this.clearLocalSession()));
  }

  /** PUT /auth/me/ — actualiza apodo (name) y apellido (last_name). El email
   *  es de solo lectura en el backend; el usuario cacheado se refresca. */
  updateProfile(payload: ProfileUpdateRequest): Observable<User> {
    return this.http.put<User>(`${this.baseUrl}/me/`, payload).pipe(
      tap((user) => {
        this.currentUserSubject.next(user);
        // la foto/apodo puede haber cambiado: que el perfil de los integrantes
        // (getUserById) se vuelva a pedir al servidor
        this.userCache.delete(user.id);
      }),
    );
  }

  /** POST /auth/change-password/ — cambia la contraseña del usuario logueado.
   *  El cambio cierra todas las sesiones de la cuenta; esta sigue con los tokens
   *  nuevos que vienen en la respuesta. El refresh guardado viaja en el body por
   *  si falta la cookie (iOS PWA): de ahí sale si la sesión se mantiene iniciada. */
  changePassword(payload: ChangePasswordRequest): Observable<ChangePasswordResponse> {
    const stored = this.session.refreshToken;
    const body = stored ? { ...payload, refresh: stored } : payload;
    const version = this.session.version;

    return this.http.post<ChangePasswordResponse>(`${this.baseUrl}/change-password/`, body).pipe(
      tap((tokens) => {
        if (this.session.version === version) this.session.save(tokens);
      }),
    );
  }

  private clearLocalSession(): void {
    this.session.clear();
    this.forgetSession();
  }

  /** Las cachés en memoria (60 s) son de la cuenta que las pidió. Sin vaciarlas,
   *  quien entraba después en la misma pestaña reanudaba con los grupos y
   *  vehículos de la sesión anterior y veía su dashboard sin pedirlo. Se
   *  vacían al cerrar sesión y otra vez al iniciarla, por si un pedido de la
   *  sesión anterior llegó tarde. */
  private clearSessionCaches(): void {
    this.groupService.invalidate();
    this.vehicleService.clearCache();
    this.tripService.clearCache();
    this.userCache.clear();
  }
}
