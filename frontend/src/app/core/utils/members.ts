import { Group } from '../models/group.model';

/**
 * Ids de quienes hoy son integrantes activos del grupo, o null si no hay grupo.
 *
 * En una liquidación puede figurar alguien que ya no está: quien se fue después
 * de la carga (conserva su parte) o quien manejó en el período sin ser
 * integrante (paga solo sus km). Al lado de su nombre se aclara.
 */
export function activeMemberIds(
  group: Pick<Group, 'members'> | null | undefined,
): Set<number> | null {
  if (!group) return null;
  return new Set(group.members.filter((m) => m.is_active).map((m) => m.user));
}
