import { CommonModule } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { Router, RouterLink } from '@angular/router';

import { Group } from '../../../core/models/group.model';
import { User } from '../../../core/models/user.model';
import { Vehicle } from '../../../core/models/vehicle.model';
import { AuthService } from '../../../core/services/auth.service';
import { GroupService } from '../../../core/services/group.service';
import { VehicleService } from '../../../core/services/vehicle.service';
import { ArgNumberPipe } from '../../../shared/pipes/arg-number.pipe';
import { ConfirmDialogComponent } from '../../../shared/confirm-dialog/confirm-dialog.component';
import { DangerButtonComponent } from '../../../shared/danger-button/danger-button.component';

@Component({
  selector: 'app-vehicle-select',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [CommonModule, RouterLink, ArgNumberPipe, ConfirmDialogComponent, DangerButtonComponent],
  templateUrl: './vehicle-select.component.html',
  styleUrl: './vehicle-select.component.scss',
})
export class VehicleSelectComponent {
  private vehicleService = inject(VehicleService);
  private groupService = inject(GroupService);
  private auth = inject(AuthService);
  private router = inject(Router);

  group = signal<Group | null>(null);
  vehicles = signal<Vehicle[]>([]);
  loading = signal(true);
  errorMessage = signal<string | null>(null);
  leavingGroupId = signal<number | null>(null);
  codeCopied = signal(false);

  lastVehicleId: number | null = null;

  /** Usuario reactivo (el fetchMe corre en paralelo con el grupo y la lista,
   *  así que puede terminar después: los roles se calculan sobre un signal). */
  private user = signal<User | null>(this.auth.getCurrentUser());

  /** Vehículos sin filtrar por grupo, para no encadenar el listado detrás de
   *  la carga del grupo (antes: me -> grupo -> vehículos, 3 round-trips
   *  seriales). Ahora los 3 corren en paralelo. */
  private allVehicles: Vehicle[] = [];
  private groupLoaded = false;
  private vehiclesLoaded = false;

  // Copia del grupo que está por abandonar, para el diálogo de confirmación
  pendingLeaveGroup = signal<Group | null>(null);
  leaveWarning = signal<string | null>(null);

  constructor() {
    this.lastVehicleId = this.vehicleService.getLastVehicleId();

    const activeGroupId = this.groupService.getActiveGroupId();

    if (activeGroupId === null) {
      // no hay grupo elegido todavía -> primero elegís el grupo
      this.router.navigate(['/grupos/selector']);
      return;
    }

    this.loading.set(true);
    this.errorMessage.set(null);

    // fetchMe, grupo y vehículos en paralelo: ninguno depende del otro.
    // fetchMe es resiliente: si falla, la lista igual se muestra.
    this.auth.fetchMe().subscribe({
      next: (user) => this.user.set(user),
      error: () => {
        /* los roles quedan ocultos, no bloqueamos la lista */
      },
    });

    this.groupService.get(activeGroupId).subscribe({
      next: (group) => {
        this.group.set(group);
        this.groupLoaded = true;
        this.applyVehicles();
      },
      error: (err: HttpErrorResponse) => {
        if (err.status !== 403 && err.status !== 404) {
          this.failLoading();
          return;
        }
        // el grupo activo ya no existe (nos sacaron, lo borraron...) ->
        // limpiamos la elección y volvemos al selector
        this.groupService.clearActiveGroup();
        this.router.navigate(['/grupos/selector']);
      },
    });

    this.vehicleService.list().subscribe({
      next: (vehicles) => {
        this.allVehicles = vehicles;
        this.vehiclesLoaded = true;
        this.applyVehicles();
      },
      error: () => this.failLoading(),
    });
  }

  private failLoading(): void {
    this.errorMessage.set('No pudimos cargar tus vehículos.');
    this.loading.set(false);
  }

  private applyVehicles(): void {
    const group = this.group();
    if (group) {
      this.vehicles.set(this.allVehicles.filter((v) => v.group === group.id));
    }
    if (this.groupLoaded && this.vehiclesLoaded) {
      this.loading.set(false);
    }
  }

  copyInviteCode(): void {
    const code = this.group()?.invite_code;
    if (!code) return;
    navigator.clipboard?.writeText(code);
    this.codeCopied.set(true);
    setTimeout(() => this.codeCopied.set(false), 2000);
  }

  changeGroup(): void {
    this.router.navigate(['/grupos/selector']);
  }

  iAmOwner(group: Group): boolean {
    const userId = this.user()?.id;
    if (userId === undefined) return false;
    return group.members.some((m) => m.user === userId && m.role === 'owner');
  }

  /** True si soy el único integrante activo del grupo, con cualquier rol. */
  iAmTheOnlyMember(group: Group): boolean {
    const userId = this.user()?.id;
    if (userId === undefined) return false;
    const active = group.members.filter((m) => m.is_active);
    return active.length === 1 && active[0].user === userId;
  }

  /** Abre el diálogo de confirmación dentro de la app (no window.confirm). */
  requestLeaveGroup(group: Group): void {
    this.leaveWarning.set(this.leaveGroupWarning(group));
    this.pendingLeaveGroup.set(group);
  }

  cancelLeaveGroup(): void {
    this.pendingLeaveGroup.set(null);
    this.leaveWarning.set(null);
  }

  private leaveGroupWarning(group: Group): string | null {
    if (this.iAmTheOnlyMember(group)) {
      // con historial el back lo archiva; sin historial lo elimina
      return (
        'Sos el único integrante: al salir, nadie más va a poder entrar al grupo. ' +
        'Si tiene viajes o cargas, se archiva con todo su historial; si no, se elimina junto con sus vehículos.'
      );
    }
    if (this.iAmOwner(group)) {
      return 'Como sos el dueño, el grupo quedará a cargo del integrante más antiguo.';
    }
    return null;
  }

  confirmLeaveGroup(): void {
    const group = this.pendingLeaveGroup();
    if (!group) return;

    this.pendingLeaveGroup.set(null);
    this.leaveWarning.set(null);
    this.leavingGroupId.set(group.id);
    this.errorMessage.set(null);

    this.groupService.leave(group.id).subscribe({
      next: () => {
        // si abandonamos el grupo en el que estábamos trabajando, volvemos
        // al selector de grupo y limpiamos la elección
        this.groupService.clearActiveGroup();
        // el último vehículo, si era de este grupo, ya no se puede abrir: sin
        // descartarlo, el próximo login o la caché mostraban un vehículo ajeno
        const lastId = this.vehicleService.getLastVehicleId();
        const lastIsInAnotherGroup = this.allVehicles.some(
          (v) => v.id === lastId && v.group !== group.id,
        );
        if (!lastIsInAnotherGroup) this.vehicleService.clearLastVehicle();
        this.vehicleService.clearCache();
        this.router.navigate(['/grupos/selector']);
      },
      error: (err) => {
        this.leavingGroupId.set(null);
        this.errorMessage.set(err.error?.detail ?? 'No pudimos abandonar el grupo.');
      },
    });
  }
}
