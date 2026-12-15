from rest_framework import permissions

from .models import GroupMembership
from .services import is_last_fuel_load


def get_membership(user, group):
    """Devuelve la membresía activa del usuario en ese grupo, o None."""
    return GroupMembership.objects.filter(group=group, user=user, is_active=True).first()


class CanManageGroup(permissions.BasePermission):
    """
    Editar el grupo es de owner y admin; cualquier integrante activo puede
    cambiar SOLO la foto (si manda otro campo junto, se rechaza todo).
    Borrarlo es solo del owner. Las demás acciones (salir, miembros) hacen
    sus propios chequeos.
    """

    def has_object_permission(self, request, view, obj):
        if view.action not in ("update", "partial_update", "destroy"):
            return True
        membership = get_membership(request.user, obj)
        if membership is None:
            return False
        if view.action == "destroy":
            self.message = "Solo el dueño del grupo puede eliminarlo."
            return membership.role == "owner"
        if membership.role in ("owner", "admin"):
            return True
        self.message = (
            "Necesitás ser administrador para modificar el grupo. "
            "Como integrante podés cambiar solo la foto."
        )
        return set(request.data.keys()) == {"avatar_url"}


class CanEditTrip(permissions.BasePermission):
    """
    Un member solo puede editar o eliminar sus propios viajes.
    Un admin/owner puede editar o eliminar los viajes de cualquier integrante
    del grupo (eliminar es el atajo para deshacer una carga equivocada).
    """

    def has_object_permission(self, request, view, obj):
        membership = get_membership(request.user, obj.vehicle.group)
        if membership is None:
            return False
        if membership.role in ("owner", "admin"):
            return True
        return obj.user_id == request.user.id


class CanEditFuelLoad(permissions.BasePermission):
    """
    Solo el owner/admin puede editar o eliminar una carga de combustible, y
    únicamente la MÁS RECIENTE del vehículo (las anteriores son histórico fijo:
    borrar/editar una carga intermedia rompería la cadena de km y las
    liquidaciones posteriores).
    """

    def has_object_permission(self, request, view, obj):
        membership = get_membership(request.user, obj.vehicle.group)
        if membership is None or membership.role not in ("owner", "admin"):
            return False
        return is_last_fuel_load(obj)
