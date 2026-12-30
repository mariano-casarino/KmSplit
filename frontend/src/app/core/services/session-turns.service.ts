import { Injectable } from '@angular/core';
import { Observable, defer } from 'rxjs';

const LOCK_NAME = 'kmsplit_session';
/** Tope para esperar a otra pestaña: una congelada por el sistema (iOS) puede
 *  quedarse con el turno sin terminar nunca. */
const MAX_WAIT_MS = 10_000;

type Release = () => void;

/**
 * Turnos para los pedidos que cambian la cookie de la sesión: entrar, renovar y
 * cerrar. La cookie es una sola para todo el navegador y renovarla invalida la
 * anterior, así que van de a uno, en el orden en que se pidieron:
 *
 * - En esta pestaña, siempre: cerrar la sesión espera a la renovación en vuelo,
 *   y entrar con otra cuenta, a que termine de cerrarse la anterior.
 * - Entre pestañas, con `navigator.locks`. Donde no está (Safari anterior a
 *   15.4, o http fuera de localhost) cada una va por su cuenta.
 */
@Injectable({ providedIn: 'root' })
export class SessionTurns {
  private busy = false;
  private waiting: (() => void)[] = [];

  run<T>(work: () => Observable<T>): Observable<T> {
    return new Observable<T>((subscriber) => {
      // `add` libera el turno al terminar o, si ya no lo espera nadie, en el acto
      const start = () => {
        if (!subscriber.closed) defer(work).subscribe(subscriber);
      };
      this.waitInTab((release) => {
        subscriber.add(release);
        const locks = navigator.locks as LockManager | undefined;
        if (!locks || subscriber.closed) return start();

        void waitOtherTabs(locks).then((releaseLock) => {
          subscriber.add(releaseLock);
          start();
        });
      });
    });
  }

  /** Sin nadie adelante, `turn` corre en el acto. */
  private waitInTab(turn: (release: Release) => void): void {
    const next = () =>
      turn(() => {
        const following = this.waiting.shift();
        if (following) following();
        else this.busy = false;
      });

    if (this.busy) {
      this.waiting.push(next);
    } else {
      this.busy = true;
      next();
    }
  }
}

function waitOtherTabs(locks: LockManager): Promise<Release> {
  return new Promise((resolve) => {
    const waiting = new AbortController();
    const timeout = setTimeout(() => waiting.abort(), MAX_WAIT_MS);

    locks
      .request(LOCK_NAME, { signal: waiting.signal }, () => {
        clearTimeout(timeout);
        return new Promise<void>((release) => resolve(release));
      })
      .catch(() => resolve(() => undefined)); // no llegó el turno: sigue sin él
  });
}
