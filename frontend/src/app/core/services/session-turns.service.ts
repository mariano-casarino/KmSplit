import { Injectable } from '@angular/core';
import { BehaviorSubject, Observable, defer, delay, first, map, takeUntil } from 'rxjs';

const LOCK_NAME = 'kmsplit_session';
/** Tope para esperar a otro: con la red colgada, o en una pestaña congelada por el
 *  sistema (iOS), un pedido puede no terminar nunca. */
export const MAX_WAIT_MS = 10_000;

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
 *
 * Un pedido puede tardar lo que sea mientras nadie espere su turno. Desde que
 * alguien espera tiene MAX_WAIT_MS, y ahí se aborta: con solo dejar de esperarlo,
 * su respuesta podría llegar después de entrar con otra cuenta y pisar la cookie.
 */
@Injectable({ providedIn: 'root' })
export class SessionTurns {
  private busy = false;
  private waiting: (() => void)[] = [];

  /** Alguien espera que termine el turno en curso. */
  private awaited = new BehaviorSubject(false);

  run<T>(work: () => Observable<T>): Observable<T> {
    return new Observable<T>((subscriber) => {
      // `add` libera el turno al terminar o, si ya no lo espera nadie, en el acto
      const start = () => {
        if (!subscriber.closed) defer(work).pipe(takeUntil(this.tooLong())).subscribe(subscriber);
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

  /** La sesión se cerró en otra pestaña, que puede estar esperando lo que haya en
   *  curso en esta. */
  awaitedElsewhere(): void {
    this.awaited.next(true);
  }

  /** Falla, y con eso aborta el pedido en curso, si alguien ya lo esperó de más. */
  private tooLong(): Observable<never> {
    return this.awaited.pipe(
      first(Boolean),
      delay(MAX_WAIT_MS),
      map(() => {
        throw new Error('El pedido no respondió a tiempo y otro esperaba su turno.');
      }),
    );
  }

  /** Sin nadie adelante, `turn` corre en el acto. */
  private waitInTab(turn: (release: Release) => void): void {
    const next = () => {
      this.awaited.next(this.waiting.length > 0);
      turn(() => {
        const following = this.waiting.shift();
        if (following) following();
        else this.busy = false;
      });
    };

    if (this.busy) {
      this.waiting.push(next);
      this.awaited.next(true);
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
