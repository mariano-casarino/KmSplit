import { Location } from '@angular/common';
import { Component, inject } from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterOutlet } from '@angular/router';
import { filter, map, take } from 'rxjs';

import { authGuard } from './core/guards/auth.guard';
import { AuthService } from './core/services/auth.service';
import { InstallService } from './core/services/install.service';
import { NotificationService } from './core/services/notification.service';
import { SessionStore } from './core/services/session-store.service';

@Component({
  selector: 'app-root',
  imports: [RouterOutlet],
  templateUrl: './app.html',
  styleUrl: './app.scss',
})
export class App {
  private router = inject(Router);

  /** Todavía no hay ninguna pantalla: los guards pueden estar consultando el
   *  servidor, y sin un aviso quedaría todo en blanco. */
  readonly opening = toSignal(
    this.router.events.pipe(
      filter((event) => event instanceof NavigationEnd),
      take(1),
      map(() => false),
    ),
    { initialValue: true },
  );

  constructor() {
    const auth = inject(AuthService);
    const notifications = inject(NotificationService);
    const session = inject(SessionStore);

    // Se instancia al arrancar para capturar `beforeinstallprompt` aunque el
    // usuario todavía no haya entrado a Perfil (el evento se dispara una sola vez).
    inject(InstallService);

    // El polling de notificaciones vive solo mientras hay sesión: arranca
    // cuando aparece el usuario logueado y se detiene al desloguearse.
    auth.currentUser$.subscribe((user) => {
      if (user) {
        notifications.startPolling();
      } else {
        notifications.stopPolling();
      }
    });

    session.closedElsewhere$.pipe(takeUntilDestroyed()).subscribe(() => {
      auth.forgetSession();
      if (this.needsSession()) this.router.navigate(['/login'], { replaceUrl: true });
    });

    // Antes de la primera navegación: los guards ya no la encuentran y dejan el
    // login, sin esperar la respuesta.
    if (session.isLeftover() && !this.isGoogleReturn()) auth.logout().subscribe();
  }

  /** La vuelta del login con Google se abre en otra ventana, que tiene el
   *  localStorage de la app pero su propio sessionStorage, siempre vacío. */
  private isGoogleReturn(): boolean {
    return inject(Location).path().startsWith('/google/auth');
  }

  /** La pantalla actual es de las que piden sesión (no el registro, por ejemplo). */
  private needsSession(): boolean {
    let route = this.router.routerState.snapshot.root;
    while (route.firstChild) route = route.firstChild;
    return !!route.routeConfig?.canActivate?.includes(authGuard);
  }
}
