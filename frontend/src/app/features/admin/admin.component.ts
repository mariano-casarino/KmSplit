import { CommonModule } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  OnInit,
  computed,
  inject,
  signal,
} from '@angular/core';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { ActivatedRoute } from '@angular/router';
import { catchError, forkJoin, map, of, switchMap } from 'rxjs';

import { Group, GroupMembership, GroupRole } from '../../core/models/group.model';
import { FuelType, Vehicle } from '../../core/models/vehicle.model';
import { User } from '../../core/models/user.model';
import { AuthService } from '../../core/services/auth.service';
import { GroupService } from '../../core/services/group.service';
import { VehicleService } from '../../core/services/vehicle.service';
import { AvatarComponent } from '../../shared/avatar/avatar.component';
import { BottomNavComponent } from '../../shared/bottom-nav/bottom-nav.component';
import { BackButtonComponent } from '../../shared/back-button/back-button.component';
import { ConfirmDialogComponent } from '../../shared/confirm-dialog/confirm-dialog.component';

@Component({
  selector: 'app-admin',
  standalone: true,
  imports: [
    CommonModule,
    ReactiveFormsModule,
    AvatarComponent,
    BottomNavComponent,
    BackButtonComponent,
    ConfirmDialogComponent,
  ],
  templateUrl: './admin.component.html',
  styleUrl: './admin.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AdminComponent implements OnInit {
  private route = inject(ActivatedRoute);
  private fb = inject(FormBuilder);
  private vehicleService = inject(VehicleService);
  private groupService = inject(GroupService);
  private auth = inject(AuthService);

  vehicleId = Number(this.route.snapshot.paramMap.get('id'));

  vehicle = signal<Vehicle | null>(null);
  group = signal<Group | null>(null);
  loading = signal(true);
  errorMessage = signal<string | null>(null);
  savingToggle = signal(false);
  toggleSaved = signal(false);
  toggleError = signal<string | null>(null);
  codeCopied = signal(false);
  /** Generar un código de invitación nuevo (W-04): diálogo, en curso y error. */
  regenerateDialog = signal(false);
  regeneratingCode = signal(false);
  codeError = signal<string | null>(null);
  memberActionError = signal<string | null>(null);
  savingVehicle = signal(false);
  vehicleSaved = signal(false);
  vehicleSaveError = signal<string | null>(null);

  fuelTypes: { value: FuelType; label: string }[] = [
    { value: 'nafta', label: 'Nafta' },
    { value: 'diesel', label: 'Diésel' },
    { value: 'gnc', label: 'GNC' },
    { value: 'electrico', label: 'Eléctrico' },
  ];

  form = this.fb.nonNullable.group({
    name: ['', Validators.required],
    fuel_type: ['' as FuelType],
    current_km: [null as number | null, [Validators.min(0)]],
  });

  confirmDialog = signal<boolean>(false);
  kmWarning = signal(false);

  removeDialog = signal<boolean>(false);
  memberToRemove = signal<GroupMembership | null>(null);

  /** Perfil del integrante abierto al tocar su nombre (acceso rápido). */
  profileMember = signal<GroupMembership | null>(null);
  profileMemberUser = signal<User | null>(null);
  loadingProfile = signal(false);

  currentUserId = signal(0);
  myRole = signal<GroupRole | null>(null);

  get canManage(): boolean {
    return this.myRole() === 'owner' || this.myRole() === 'admin';
  }

  readonly activeMembers = computed<GroupMembership[]>(() =>
    (this.group()?.members ?? []).filter((m) => m.is_active),
  );

  /** Con liquidaciones el km se actualiza solo con cada carga (M-06). Si el
   *  back todavía no manda el dato, se edita como antes. */
  readonly kmEditable = computed(() => this.vehicle()?.current_km_editable !== false);

  ngOnInit(): void {
    // Velocidad: usuario y vehículo son independientes -> paralelo. fetchMe es
    // resiliente: si falla, la pantalla del vehículo igual se renderiza.
    // El grupo va con switchMap para que sea una sola cadena de requests en vez
    // de dos round-trips en serie: antes se pedía recién después de que llegara
    // el vehículo, y el loading seguía en true hasta entonces.
    forkJoin({
      user: this.auth.fetchMe().pipe(catchError(() => of(null))),
      vehicle: this.vehicleService.get(this.vehicleId),
    })
      .pipe(
        switchMap(({ user, vehicle }) =>
          this.groupService.get(vehicle.group).pipe(
            map((group) => ({ group, vehicle, user })),
            // si el grupo no se puede cargar, igual mostramos el vehículo
            catchError(() => of({ group: null, vehicle, user })),
          ),
        ),
      )
      .subscribe({
        next: ({ group, vehicle, user }) => {
          if (user) this.currentUserId.set(user.id);
          this.vehicle.set(vehicle);
          this.form.patchValue({
            name: vehicle.name,
            fuel_type: vehicle.fuel_type,
            current_km: vehicle.current_km,
          });
          if (group) {
            this.group.set(group);
            const membership = group.members.find((m) => m.user === user?.id);
            this.myRole.set(membership?.role ?? null);
          } else {
            this.errorMessage.set('No pudimos cargar el grupo.');
          }
          this.loading.set(false);
        },
        error: () => {
          this.errorMessage.set('No pudimos cargar este vehículo.');
          this.loading.set(false);
        },
      });
  }

  /** Refresca el grupo después de cambiar un rol o dar de baja a alguien.
   *  No toca `loading`: acá la pantalla ya está pintada y no queremos parpadear. */
  private loadGroup(groupId: number): void {
    this.groupService.get(groupId).subscribe({
      next: (group) => {
        this.group.set(group);
        const membership = group.members.find((m) => m.user === this.currentUserId());
        this.myRole.set(membership?.role ?? null);
      },
      error: () => {
        this.errorMessage.set('No pudimos cargar el grupo.');
      },
    });
  }

  toggleSplit(): void {
    const vehicle = this.vehicle();
    if (!vehicle) return;

    if (!this.canManage) {
      this.toggleError.set('Solo el administrador del grupo puede cambiar esta opción.');
      return;
    }

    this.savingToggle.set(true);
    this.toggleSaved.set(false);
    this.toggleError.set(null);

    this.vehicleService
      .update(vehicle.id, {
        split_unassigned_km_all_members: !vehicle.split_unassigned_km_all_members,
      })
      .subscribe({
        next: (updated) => {
          this.vehicle.set(updated);
          this.savingToggle.set(false);
          this.toggleSaved.set(true);
        },
        error: () => {
          this.savingToggle.set(false);
          this.toggleError.set('No pudimos guardar el cambio.');
        },
      });
  }

  requestSaveVehicle(): void {
    const vehicle = this.vehicle();
    if (!vehicle || this.form.invalid) {
      this.form.markAllAsTouched();
      return;
    }

    // detectamos qué cambió para decidir el aviso del diálogo
    this.kmWarning.set(this.kmChanged(vehicle));
    this.confirmDialog.set(true);
  }

  private kmChanged(vehicle: Vehicle): boolean {
    const { current_km } = this.form.getRawValue();
    return this.kmEditable() && current_km !== null && Number(current_km) !== vehicle.current_km;
  }

  confirmSaveVehicle(): void {
    const vehicle = this.vehicle();
    if (!vehicle) return;

    this.confirmDialog.set(false);
    this.savingVehicle.set(true);
    this.vehicleSaved.set(false);
    this.vehicleSaveError.set(null);

    const { name, fuel_type, current_km } = this.form.getRawValue();

    this.vehicleService
      .update(vehicle.id, {
        name,
        fuel_type: fuel_type || undefined,
        // solo reenviamos km si el usuario lo cambió
        ...(this.kmChanged(vehicle) ? { current_km: Number(current_km) } : {}),
      })
      .subscribe({
        next: (updated) => {
          this.vehicle.set(updated);
          this.savingVehicle.set(false);
          this.vehicleSaved.set(true);
        },
        error: (err) => {
          this.savingVehicle.set(false);
          // debajo del botón: si fuera errorMessage, taparía toda la pantalla
          this.vehicleSaveError.set(
            err.error?.detail ?? err.error?.current_km?.[0] ?? 'No pudimos guardar los cambios.',
          );
        },
      });
  }

  cancelSaveVehicle(): void {
    this.confirmDialog.set(false);
  }

  fuelLabel(value: FuelType): string {
    return this.fuelTypes.find((f) => f.value === value)?.label ?? 'Sin especificar';
  }

  copyInviteCode(): void {
    const code = this.group()?.invite_code;
    if (!code) return;
    navigator.clipboard?.writeText(code);
    this.codeCopied.set(true);
    setTimeout(() => this.codeCopied.set(false), 2000);
  }

  requestRegenerateCode(): void {
    this.codeError.set(null);
    this.regenerateDialog.set(true);
  }

  cancelRegenerateCode(): void {
    this.regenerateDialog.set(false);
  }

  confirmRegenerateCode(): void {
    const group = this.group();
    if (!group) return;

    this.regenerateDialog.set(false);
    this.regeneratingCode.set(true);
    this.codeError.set(null);

    this.groupService.regenerateInviteCode(group.id).subscribe({
      next: (updated) => {
        this.group.set(updated);
        this.regeneratingCode.set(false);
      },
      error: (err) => {
        this.regeneratingCode.set(false);
        this.codeError.set(err.error?.detail ?? 'No pudimos generar un código nuevo.');
      },
    });
  }

  canModify(member: GroupMembership): boolean {
    const role = this.myRole();
    if (member.user === this.currentUserId()) return false;
    if (role === 'owner') return true;
    if (role === 'admin') return member.role === 'member';
    return false;
  }

  canPromote(member: GroupMembership): boolean {
    return this.canModify(member) && member.role === 'member';
  }

  canDemote(member: GroupMembership): boolean {
    return this.myRole() === 'owner' && member.role === 'admin';
  }

  canRemove(member: GroupMembership): boolean {
    return this.canModify(member);
  }

  changeRole(member: GroupMembership, newRole: 'admin' | 'member'): void {
    const group = this.group();
    if (!group) return;

    this.memberActionError.set(null);

    this.groupService.updateMember(group.id, member.user, { role: newRole }).subscribe({
      next: () => this.loadGroup(group.id),
      error: (err) => {
        this.memberActionError.set(err.error?.detail ?? 'No pudimos cambiar el rol.');
      },
    });
  }

  removeMember(member: GroupMembership): void {
    this.memberToRemove.set(member);
    this.removeDialog.set(true);
  }

  confirmRemoveMember(): void {
    const member = this.memberToRemove();
    const group = this.group();
    if (!member || !group) return;

    this.removeDialog.set(false);
    this.memberToRemove.set(null);
    this.memberActionError.set(null);

    this.groupService.updateMember(group.id, member.user, { remove: true }).subscribe({
      next: () => this.loadGroup(group.id),
      error: (err) => {
        this.memberActionError.set(err.error?.detail ?? 'No pudimos dar de baja al integrante.');
      },
    });
  }

  cancelRemoveMember(): void {
    this.removeDialog.set(false);
    this.memberToRemove.set(null);
  }

  openMemberProfile(member: GroupMembership): void {
    this.profileMember.set(member);
    this.loadingProfile.set(true);
    this.auth.getUserById(member.user).subscribe({
      next: (profile) => {
        this.profileMemberUser.set(profile);
        this.loadingProfile.set(false);
      },
      error: () => {
        this.loadingProfile.set(false);
      },
    });
  }

  closeMemberProfile(): void {
    this.profileMember.set(null);
    this.profileMemberUser.set(null);
  }

  /** Texto del diálogo "Eliminar integrante" (el componente compartido no
   * renderiza HTML, así que va el mensaje armado como texto plano). */
  memberRemoveMessage(member: GroupMembership): string {
    return `¿Estás seguro de eliminar a "${member.user_name}" del Grupo "${this.group()?.name ?? ''}" de manera definitiva?`;
  }

  /** Apodo para el avatar: nombre real + apellido (o apodo si no hay). */
  memberProfileDisplay(profile: User): string {
    const source = profile.first_name?.trim() || profile.name?.trim() || '';
    const last = profile.last_name?.trim() ?? '';
    return [source, last].filter(Boolean).join(' ').trim();
  }

  fullName(profile: User): string {
    return [profile.first_name, profile.last_name].filter(Boolean).join(' ').trim();
  }

  joinedLabel(value: string): string {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    return date.toLocaleDateString('es-AR', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });
  }

  roleLabel(role: GroupRole): string {
    if (role === 'owner') return 'Owner';
    if (role === 'admin') return 'Admin';
    return 'Member';
  }
}
