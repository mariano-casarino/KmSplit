import { DOCUMENT, Injectable, inject } from '@angular/core';
import { Observable, filter, fromEvent, map, merge } from 'rxjs';

import { AccessTokenResponse } from '../models/auth.model';
import { isIosInstalledApp } from '../utils/ios-app';

const ACCESS_TOKEN_KEY = 'kmsplit_access_token';
const REFRESH_TOKEN_KEY = 'kmsplit_refresh_token';
const SESSION_KEY = 'kmsplit_session';

/**
 * Dónde queda guardada la sesión en este navegador.
 *
 * - "Mantener sesión iniciada" tildado: el access y el refresh en localStorage,
 *   los mismos para todas las pestañas. El refresh es el respaldo de la cookie
 *   para la PWA de iOS.
 * - Destildado: el access en sessionStorage, uno por pestaña. El refresh está
 *   solo en la cookie, que se va al cerrar el navegador. En la app instalada en
 *   iPhone no se va: ver isLeftover.
 *
 * En los dos casos queda en localStorage una marca al azar, distinta en cada
 * inicio de sesión. No sirve para entrar: con ella una pestaña nueva sabe que
 * puede pedir un access con la cookie, y las demás, que la sesión se cerró.
 */
@Injectable({ providedIn: 'root' })
export class SessionStore {
  private document = inject(DOCUMENT);

  /** La marca de la sesión con la que trabaja esta pestaña. */
  private known = this.id;

  /** Cuántas veces esta pestaña abrió o cerró la sesión. */
  private changes = 0;

  /** Avisa cuando otra pestaña cerró la sesión de esta, o entró con otra. Al
   *  volver a mirar la pestaña se revisa igual: dormida puede perderse el aviso. */
  readonly closedElsewhere$: Observable<void> = merge(
    fromEvent(window, 'storage'),
    fromEvent(window, 'pageshow'),
    fromEvent(this.document, 'visibilitychange'),
  ).pipe(
    filter(() => this.wasClosedElsewhere()),
    map(() => undefined),
  );

  /** La marca de la sesión abierta en el navegador, o null si no hay. */
  get id(): string | null {
    return localStorage.getItem(SESSION_KEY);
  }

  /** Cambia cada vez que la sesión se abre o se cierra, en esta pestaña o en
   *  otra. Una respuesta pedida con otro valor es de una sesión que ya no está. */
  get version(): string {
    return `${this.id}/${this.changes}`;
  }

  get accessToken(): string | null {
    const own = sessionStorage.getItem(ACCESS_TOKEN_KEY);
    // el de esta pestaña vale mientras siga abierta la sesión que se lo dio
    if (own && sessionStorage.getItem(SESSION_KEY) === this.id) return own;
    return localStorage.getItem(ACCESS_TOKEN_KEY);
  }

  get refreshToken(): string | null {
    return localStorage.getItem(REFRESH_TOKEN_KEY);
  }

  /** Hay una sesión, aunque esta pestaña todavía no tenga un access. */
  exists(): boolean {
    return !!this.accessToken || !!this.id;
  }

  /** Al abrir la app instalada en iPhone: quedó una sesión destildada de cuando se
   *  cerró. iOS conserva la cookie, pero vacía el sessionStorage; por eso está la
   *  marca y falta el access. Una recarga, en cambio, no lo vacía. */
  isLeftover(): boolean {
    return (
      isIosInstalledApp() &&
      !!this.id &&
      !sessionStorage.getItem(ACCESS_TOKEN_KEY) &&
      !localStorage.getItem(ACCESS_TOKEN_KEY) &&
      !this.refreshToken
    );
  }

  /** Guarda una sesión recién iniciada. */
  open(tokens: AccessTokenResponse): void {
    this.changes++;
    localStorage.setItem(SESSION_KEY, Math.random().toString(36).slice(2));
    this.save(tokens);
  }

  /** Guarda los tokens renovados. El refresh viene solo si se eligió mantener la
   *  sesión iniciada. */
  save({ access, refresh }: AccessTokenResponse): void {
    if (!this.id) return this.open({ access, refresh });
    this.known = this.id;

    if (refresh) {
      this.clearTab();
      localStorage.setItem(ACCESS_TOKEN_KEY, access);
      localStorage.setItem(REFRESH_TOKEN_KEY, refresh);
    } else {
      localStorage.removeItem(ACCESS_TOKEN_KEY);
      localStorage.removeItem(REFRESH_TOKEN_KEY);
      sessionStorage.setItem(ACCESS_TOKEN_KEY, access);
      sessionStorage.setItem(SESSION_KEY, this.id);
    }
  }

  /** Borra la sesión de todo el navegador. */
  clear(): void {
    this.changes++;
    this.clearTab();
    localStorage.removeItem(ACCESS_TOKEN_KEY);
    localStorage.removeItem(REFRESH_TOKEN_KEY);
    localStorage.removeItem(SESSION_KEY);
    this.known = null;
  }

  /** Borra solo lo de esta pestaña. */
  clearTab(): void {
    sessionStorage.removeItem(ACCESS_TOKEN_KEY);
    sessionStorage.removeItem(SESSION_KEY);
  }

  private wasClosedElsewhere(): boolean {
    const previous = this.known;
    this.known = this.id;
    return previous !== null && previous !== this.known;
  }
}
