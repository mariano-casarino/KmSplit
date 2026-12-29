import { Component, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterOutlet } from '@angular/router';
import { filter, map, take } from 'rxjs';

import { AuthService } from './core/services/auth.service';
import { InstallService } from './core/services/install.service';
import { NotificationService } from './core/services/notification.service';

@Component({
  selector: 'app-root',
  imports: [RouterOutlet],
  templateUrl: './app.html',
  styleUrl: './app.scss',
})
export class App {
  /** Todavía no hay ninguna pantalla: los guards pueden estar consultando el
   *  servidor, y sin un aviso quedaría todo en blanco. */
  readonly opening = toSignal(
    inject(Router).events.pipe(
      filter((event) => event instanceof NavigationEnd),
      take(1),
      map(() => false),
    ),
    { initialValue: true },
  );

  constructor() {
    const auth = inject(AuthService);
    const notifications = inject(NotificationService);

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
  }
}
