import math

from django.conf import settings
from django.core.cache import cache
from django.db import connection, models, transaction
from django.http import JsonResponse
from django.utils import timezone
from rest_framework import permissions, status, viewsets
from rest_framework.decorators import action
from rest_framework.exceptions import (
    APIException,
    NotFound,
    PermissionDenied,
    Throttled,
    ValidationError,
)
from rest_framework.response import Response
from rest_framework.throttling import UserRateThrottle

from . import services
from .formatting import format_money
from .models import (
    FuelLoad,
    Group,
    GroupMembership,
    Notification,
    Settlement,
    Trip,
    Vehicle,
    generate_invite_code,
)
from .permissions import CanEditFuelLoad, CanEditTrip, CanManageGroup, get_membership
from .serializers import (
    FuelLoadSerializer,
    GroupMembershipSerializer,
    GroupSerializer,
    JoinGroupSerializer,
    NotificationSerializer,
    SettlementSerializer,
    TripSerializer,
    VehicleSerializer,
)


class Conflict(APIException):
    status_code = status.HTTP_409_CONFLICT
    default_detail = "No se puede completar la operación."
    default_code = "conflict"


JOIN_LIMIT_MESSAGE = "Demasiados intentos. Probá de nuevo en un rato."


class JoinRateThrottle(UserRateThrottle):
    """Unirse por código tiene un límite por usuario (cuenta también los
    códigos inválidos), así no se pueden probar códigos al azar."""

    scope = "group_join"


class JoinLimitReached(Throttled):
    """429 con el mensaje en castellano y el Retry-After de siempre."""

    def __init__(self, wait):
        super().__init__(detail=JOIN_LIMIT_MESSAGE)
        self.wait = math.ceil(wait) if wait else None


def _has_history(vehicles):
    """True si alguno de esos vehículos tiene viajes o cargas registradas."""
    return (
        Trip.objects.filter(vehicle__in=vehicles).exists()
        or FuelLoad.objects.filter(vehicle__in=vehicles).exists()
    )


def _delete_without_history(instance, vehicles, message):
    """Borra el grupo o vehículo solo si no tiene historial; si no, 409. El
    ProtectedError se atrapa por las dudas: antes ese caso terminaba en 500."""
    if _has_history(vehicles):
        raise Conflict(message)
    try:
        instance.delete()
    except models.ProtectedError:
        raise Conflict(message) from None


class LockVehicleOnWriteMixin:
    """Crear, editar o borrar corre en una transacción y con la fila del
    vehículo bloqueada desde la validación hasta el recálculo. Así dos
    requests del mismo vehículo pasan de a una (la segunda valida contra lo que
    dejó la primera) y, si algo falla, no queda nada a medias.

    Lo que sale de la base (cache, notificaciones, backup a Sheets) va con
    transaction.on_commit: corre después del commit, con el bloqueo liberado."""

    # cómo se llega al id del vehículo desde el objeto de la vista
    locked_vehicle_attr = "vehicle_id"

    def _requested_vehicle_id(self, request):
        """El vehículo que viene en el body, si el usuario lo puede ver (si no,
        la validación lo rechaza igual y no hace falta bloquear nada)."""
        try:
            vehicle_id = int(request.data.get("vehicle"))
        except (AttributeError, TypeError, ValueError):
            return None
        visible = Vehicle.objects.filter(
            pk=vehicle_id,
            group__members__user=request.user,
            group__members__is_active=True,
        ).exists()
        return vehicle_id if visible else None

    def create(self, request, *args, **kwargs):
        with transaction.atomic():
            services.lock_vehicles(self._requested_vehicle_id(request))
            return super().create(request, *args, **kwargs)

    def update(self, request, *args, **kwargs):
        with transaction.atomic():
            current = getattr(self.get_object(), self.locked_vehicle_attr)
            services.lock_vehicles(current, self._requested_vehicle_id(request))
            # super() vuelve a leer el objeto, ya con el vehículo bloqueado
            return super().update(request, *args, **kwargs)

    def destroy(self, request, *args, **kwargs):
        with transaction.atomic():
            services.lock_vehicles(getattr(self.get_object(), self.locked_vehicle_attr))
            return super().destroy(request, *args, **kwargs)


def health_check(request):
    """GET /api/health/ — sin auth. Lo usan los pings de keep-alive
    (UptimeRobot o el cron de Vercel) para mantener el container despierto,
    y reporta el estado de la base y del Redis configurado."""
    result = {"db": "ok", "redis": "not-configured"}

    db_ok = True
    try:
        connection.ensure_connection()
    except Exception:
        db_ok = False
        result["db"] = "error"

    redis_url = getattr(settings, "REDIS_URL", "")
    if redis_url and settings.CACHES["default"]["BACKEND"].endswith("RedisCache"):
        try:
            # Usa el cliente poolado de Django (misma conexión reutilizada entre
            # requests) en lugar de abrir una conexión Redis nueva por ping.
            cache.set("health_ping", "1", 10)
            cache.get("health_ping")
            result["redis"] = "ok"
        except Exception:
            result["redis"] = "error"

    result["status"] = "ok" if db_ok else "error"
    if db_ok:
        return JsonResponse(result)
    return JsonResponse(result, status=503)


class GroupViewSet(viewsets.ModelViewSet):
    serializer_class = GroupSerializer
    permission_classes = [permissions.IsAuthenticated, CanManageGroup]

    def get_queryset(self):
        return Group.objects.filter(
            members__user=self.request.user,
            members__is_active=True,
            archived_at__isnull=True,
        ).distinct()

    def get_throttles(self):
        if self.action == "join":
            return [JoinRateThrottle()]
        return super().get_throttles()

    def throttled(self, request, wait):
        raise JoinLimitReached(wait)

    def perform_destroy(self, instance):
        # el permiso ya validó que sea el owner. Primero los vehículos, como
        # toda escritura; el historial se revisa ya con el bloqueo.
        with transaction.atomic():
            instance = services.lock_group(instance.pk)
            if instance is None:
                raise NotFound()
            _delete_without_history(
                instance,
                instance.vehicles.all(),
                "El grupo tiene viajes o cargas registradas, así que no se puede eliminar.",
            )

    @action(detail=False, methods=["post"])
    def join(self, request):
        """POST /api/groups/join/  body: {"invite_code": "A3F91B2C"}"""
        serializer = JoinGroupSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)

        with transaction.atomic():
            # primero los vehículos y después el grupo, como toda escritura:
            # una carga que entra al mismo tiempo ve al integrante
            # nuevo o no, nunca a medias. Si mientras tanto el grupo se borró,
            # se archivó o cambió el código, ya no se entra.
            group = services.lock_group(
                serializer.group.pk,
                invite_code=serializer.validated_data["invite_code"],
                archived_at__isnull=True,
            )
            if group is None:
                raise ValidationError({"invite_code": ["Código de invitación inválido"]})
            membership, created = GroupMembership.objects.get_or_create(
                group=group, user=request.user, defaults={"role": "member"}
            )
            if not created and not membership.is_active:
                # quien vuelve entra como integrante, tuviera el rol que tuviera
                membership.is_active = True
                membership.removed_at = None
                membership.role = "member"
                membership.save(update_fields=["is_active", "removed_at", "role"])

            for vehicle in group.vehicles.all():
                services.invalidate_vehicle_dashboard(vehicle.id)

        return Response(GroupSerializer(group).data, status=status.HTTP_200_OK)

    @action(detail=True, methods=["post"])
    def leave(self, request, pk=None):
        """POST /api/groups/{pk}/leave/ — el usuario abandona el grupo."""
        group = self.get_object()
        with transaction.atomic():
            # primero los vehículos, como toda escritura: si no, un
            # borrado en cascada toma viajes y partes antes que el vehículo.
            # Después la fila del grupo: dos que salen a la vez pasan de a
            # uno aunque el grupo no tenga vehículos.
            group = services.lock_group(group.pk, archived_at__isnull=True)
            if group is None:
                raise NotFound()
            membership = get_membership(request.user, group)
            if membership is None:
                return Response(
                    {"detail": "No sos miembro de este grupo."},
                    status=status.HTTP_400_BAD_REQUEST,
                )

            others = group.members.filter(is_active=True).exclude(user=request.user)
            detail = "Saliste del grupo."
            if not others.exists():
                # era el último: sin historial el grupo se elimina (y sus
                # vehículos con él); con historial se archiva y se conserva
                # todo. Antes el borrado chocaba con las liquidaciones.
                if not _has_history(group.vehicles.all()):
                    group.delete()
                    return Response(
                        {"detail": "Eras el único integrante, así que el grupo se eliminó."}
                    )
                group.archived_at = timezone.now()
                group.save(update_fields=["archived_at"])
                detail = (
                    "Eras el único integrante: el grupo se archivó y su historial quedó guardado."
                )
            elif membership.role == "owner":
                # el más antiguo de los que quedan pasa a ser dueño
                successor = others.order_by("joined_at").first()
                successor.role = "owner"
                successor.save(update_fields=["role"])

            membership.is_active = False
            membership.removed_at = timezone.now()
            membership.role = "member"  # si vuelve, entra como integrante
            membership.save(update_fields=["is_active", "removed_at", "role"])

            for vehicle in group.vehicles.all():
                services.invalidate_vehicle_dashboard(vehicle.id)

        return Response({"detail": detail})

    @action(detail=True, methods=["post"], url_path="invite-code")
    def regenerate_invite_code(self, request, pk=None):
        """POST /api/groups/{pk}/invite-code/ — el dueño o un admin genera un
        código nuevo y el anterior deja de servir."""
        group = self.get_object()
        membership = get_membership(request.user, group)
        if membership is None or membership.role not in ("owner", "admin"):
            return Response(
                {"detail": "Solo el dueño o un administrador puede generar un código nuevo."},
                status=status.HTTP_403_FORBIDDEN,
            )
        with transaction.atomic():
            group = services.lock_group(group.pk)
            if group is None:
                raise NotFound()
            group.invite_code = generate_invite_code()
            group.save(update_fields=["invite_code"])
            # el dashboard cacheado trae el grupo con el código
            for vehicle in group.vehicles.all():
                services.invalidate_vehicle_dashboard(vehicle.id)
        return Response(GroupSerializer(group).data)

    @action(detail=True, methods=["patch"], url_path="members/(?P<user_id>[^/.]+)")
    def update_member(self, request, pk=None, user_id=None):
        group = self.get_object()
        with transaction.atomic():
            # primero los vehículos y después el grupo, como toda escritura
            group = services.lock_group(group.pk)
            if group is None:
                raise NotFound()
            # el permiso se mira ya con el bloqueo: mientras se esperaba, quien
            # pide pudo salir del grupo o dejar de ser el dueño
            acting_membership = get_membership(request.user, group)
            if acting_membership is None or acting_membership.role not in ("owner", "admin"):
                return Response(
                    {"detail": "No tenés permiso para modificar miembros de este grupo"},
                    status=status.HTTP_403_FORBIDDEN,
                )
            return self._change_member(request, group, acting_membership, user_id)

    def _change_member(self, request, group, acting_membership, user_id):
        target = GroupMembership.objects.filter(
            group=group, user_id=user_id, is_active=True
        ).first()
        if target is None:
            return Response({"detail": "Miembro no encontrado"}, status=status.HTTP_404_NOT_FOUND)

        if target.role == "owner" and acting_membership.role == "owner":
            # hay un solo dueño, así que es quien pide: el grupo quedaría sin ninguno
            return Response(
                {
                    "detail": "Sos el dueño del grupo: no podés cambiar tu rol ni darte de baja. "
                    'Si querés irte, usá "Abandonar este grupo" y otro integrante pasa a ser '
                    "el dueño."
                },
                status=status.HTTP_400_BAD_REQUEST,
            )

        new_role = request.data.get("role")
        if new_role:
            if new_role not in ("admin", "member"):
                return Response({"detail": "Rol inválido"}, status=status.HTTP_400_BAD_REQUEST)

            if acting_membership.role == "admin":
                # un admin solo puede promover a un member a admin -- no
                # puede tocar a otro admin ni degradar a nadie
                if target.role != "member" or new_role != "admin":
                    return Response(
                        {"detail": "Como admin, solo podés promover a un member a admin"},
                        status=status.HTTP_403_FORBIDDEN,
                    )
            # si es owner, puede poner cualquiera de los dos roles sin restricción

            target.role = new_role

        if request.data.get("remove"):
            if acting_membership.role == "admin" and target.role != "member":
                return Response(
                    {"detail": "Como admin, solo podés dar de baja a members"},
                    status=status.HTTP_403_FORBIDDEN,
                )
            target.is_active = False
            target.removed_at = timezone.now()
            target.role = "member"  # si vuelve, entra como integrante
            # el código cambia, así no vuelve a entrar con el que tenía
            group.invite_code = generate_invite_code()
            group.save(update_fields=["invite_code"])

        target.save()
        for vehicle in group.vehicles.all():
            services.invalidate_vehicle_dashboard(vehicle.id)
        return Response(GroupMembershipSerializer(target).data)


class VehicleViewSet(LockVehicleOnWriteMixin, viewsets.ModelViewSet):
    serializer_class = VehicleSerializer
    # editar el vehículo guarda la fila entera, current_km incluido: sin el
    # bloqueo, una carga que entraba en el medio quedaba pisada
    locked_vehicle_attr = "pk"
    permission_classes = [permissions.IsAuthenticated]

    def get_queryset(self):
        return Vehicle.objects.filter(
            group__members__user=self.request.user, group__members__is_active=True
        ).distinct()

    @action(detail=True, methods=["get"], url_path="dashboard")
    def dashboard(self, request, pk=None):
        """GET /api/vehicles/{id}/dashboard/

        Devuelve vehicle + group + trips + fuel_loads + settlements en 1
        sola request. Optimiza las 4-5 requests que summary/history/etc.
        hacían por separado (evita round-trips + serialización)."""
        vehicle = self.get_object()

        cache_key = services.dashboard_cache_key(vehicle.id)
        cached = cache.get(cache_key)
        if cached is not None:
            return self._dashboard_response(cached)

        # El grupo es el del vehículo: ya sabemos que el user es miembro
        # (get_object() filtró por group__members__user). Antes se hacía una
        # consulta por el grupo del usuario y se pisaba con esta en todos los
        # casos, porque vehicle.group_id siempre está seteado.
        group = None
        if vehicle.group_id:
            group = (
                Group.objects.filter(id=vehicle.group_id)
                .prefetch_related("members", "members__user")
                .first()
            )

        trips = (
            Trip.objects.filter(vehicle=vehicle)
            .select_related("user", "settlement", "edited_by")
            .order_by("-trip_date")
        )
        fuel_loads = (
            FuelLoad.objects.filter(vehicle=vehicle)
            .select_related("loaded_by")
            .order_by("-load_date")
        )
        # vehicle: equal_split lo lee en las liquidaciones sin regla guardada
        settlements = (
            Settlement.objects.filter(vehicle=vehicle)
            .select_related("vehicle")
            .prefetch_related("details", "details__user", "fuel_load", "fuel_load__loaded_by")
            .order_by("-created_at")
        )

        payload = {
            "vehicle": VehicleSerializer(vehicle).data,
            "group": GroupSerializer(group).data if group else None,
            "trips": TripSerializer(trips, many=True).data,
            "fuel_loads": FuelLoadSerializer(fuel_loads, many=True).data,
            "settlements": SettlementSerializer(settlements, many=True).data,
        }
        cache.set(cache_key, payload, timeout=services.DASHBOARD_CACHE_TTL)
        return self._dashboard_response(payload)

    def _dashboard_response(self, payload):
        """El dashboard es específico del usuario (get_object() ya filtró por
        pertenencia al grupo), así que NUNCA puede ir a una cache compartida: de
        ahí `private`. Y `no-cache` no significa "no guardar", sino "guardá pero
        revalidá": combinado con el ETag que arma ConditionalGetMiddleware, las
        navegaciones repetidas (resumen -> historial -> liquidación) bajan un
        304 sin cuerpo en vez de todo el payload."""
        response = Response(payload)
        response["Cache-Control"] = "private, no-cache"
        return response

    def perform_create(self, serializer):
        group = serializer.validated_data["group"]
        membership = get_membership(self.request.user, group)
        if membership is None or membership.role not in ("owner", "admin"):
            raise PermissionDenied("Solo el owner o admin puede crear vehículos")
        serializer.save()

    def perform_update(self, serializer):
        # Editar los datos del vehículo (nombre, combustible, foto, km actuales)
        # es tarea del owner/admin. Los members pueden ver pero no modificar.
        membership = get_membership(self.request.user, serializer.instance.group)
        if membership is None or membership.role not in ("owner", "admin"):
            raise PermissionDenied(
                "Necesitás ser administrador para modificar los datos del vehículo."
            )
        vehicle = serializer.save()
        # el inicio lee nombre y foto del dashboard cacheado
        services.invalidate_vehicle_dashboard(vehicle.id)

    def perform_destroy(self, instance):
        membership = get_membership(self.request.user, instance.group)
        if membership is None or membership.role != "owner":
            raise PermissionDenied("Solo el dueño del grupo puede eliminar un vehículo.")
        _delete_without_history(
            instance,
            [instance],
            "El vehículo tiene viajes o cargas registradas, así que no se puede eliminar.",
        )


class TripViewSet(LockVehicleOnWriteMixin, viewsets.ModelViewSet):
    serializer_class = TripSerializer
    permission_classes = [permissions.IsAuthenticated]
    http_method_names = ["get", "post", "patch", "delete", "head", "options"]

    def get_queryset(self):
        qs = Trip.objects.filter(
            vehicle__group__members__user=self.request.user,
            vehicle__group__members__is_active=True,
        ).distinct()
        vehicle_id = self.request.query_params.get("vehicle")
        if vehicle_id:
            qs = qs.filter(vehicle_id=vehicle_id)
        return qs.order_by("-trip_date")

    def perform_create(self, serializer):
        trip = serializer.save(user=self.request.user)
        services.assign_and_recalculate_trip(trip)
        services.invalidate_vehicle_dashboard(trip.vehicle_id)
        services.notify_members(
            actor=self.request.user,
            vehicle=trip.vehicle,
            kind="trip",
            message=(
                f"{self.request.user.name} registró un viaje de "
                f"{trip.km_traveled} km el {trip.trip_date:%d/%m}."
            ),
            link=f"/vehiculo/{trip.vehicle_id}/historial",
            record_id=trip.id,
        )

    def perform_update(self, serializer):
        # los períodos que tocaba antes de editarlo también se recalculan
        previous_range = (serializer.instance.start_km, serializer.instance.end_km)
        trip = serializer.save(edited_by=self.request.user)
        services.assign_and_recalculate_trip(trip, previous_range)
        services.invalidate_vehicle_dashboard(trip.vehicle_id)

    def perform_destroy(self, instance):
        # borrar un viaje es el atajo para una carga equivocada: se recalculan
        # las liquidaciones que lo incluían (sus km vuelven a "sin asignar")
        services.delete_trip_and_recalculate(instance)

    def get_permissions(self):
        if self.action in ("update", "partial_update", "destroy"):
            return [permissions.IsAuthenticated(), CanEditTrip()]
        return [permissions.IsAuthenticated()]


class FuelLoadViewSet(LockVehicleOnWriteMixin, viewsets.ModelViewSet):
    serializer_class = FuelLoadSerializer
    permission_classes = [permissions.IsAuthenticated]
    http_method_names = ["get", "post", "patch", "delete", "head", "options"]

    def get_queryset(self):
        qs = FuelLoad.objects.filter(
            vehicle__group__members__user=self.request.user,
            vehicle__group__members__is_active=True,
        ).distinct()
        vehicle_id = self.request.query_params.get("vehicle")
        if vehicle_id:
            qs = qs.filter(vehicle_id=vehicle_id)
        return qs.order_by("-load_date")

    def perform_create(self, serializer):
        fuel_load = serializer.save(loaded_by=self.request.user)
        services.create_settlement_for_fuel_load(fuel_load)
        services.invalidate_vehicle_dashboard(fuel_load.vehicle_id)
        services.notify_members(
            actor=self.request.user,
            vehicle=fuel_load.vehicle,
            kind="fuel",
            message=(
                f"{self.request.user.name} cargó ${format_money(fuel_load.amount)} de "
                f"combustible. Hay un resumen nuevo."
            ),
            link=f"/vehiculo/{fuel_load.vehicle_id}/resumen",
            record_id=fuel_load.id,
        )
        return fuel_load

    def perform_update(self, serializer):
        fuel_load = serializer.save()
        services.sync_settlement_for_fuel_load(fuel_load)
        services.invalidate_vehicle_dashboard(fuel_load.vehicle_id)
        return fuel_load

    def perform_destroy(self, instance):
        services.delete_settlement_for_fuel_load(instance)
        services.invalidate_vehicle_dashboard(instance.vehicle_id)
        instance.delete()

    def get_permissions(self):
        if self.action in ("update", "partial_update", "destroy"):
            return [permissions.IsAuthenticated(), CanEditFuelLoad()]
        return [permissions.IsAuthenticated()]


class SettlementViewSet(viewsets.ReadOnlyModelViewSet):
    serializer_class = SettlementSerializer
    permission_classes = [permissions.IsAuthenticated]

    def get_queryset(self):
        qs = (
            Settlement.objects.filter(
                vehicle__group__members__user=self.request.user,
                vehicle__group__members__is_active=True,
            )
            .distinct()
            .select_related("vehicle")
        )
        vehicle_id = self.request.query_params.get("vehicle")
        if vehicle_id:
            qs = qs.filter(vehicle_id=vehicle_id)
        return qs.order_by("-created_at")

    @action(detail=True, methods=["patch"])
    def mark_status(self, request, pk=None):
        settlement = self.get_object()
        membership = get_membership(request.user, settlement.vehicle.group)
        if membership is None or membership.role not in ("owner", "admin"):
            return Response(
                {"detail": "Solo el owner o admin puede cambiar el estado"},
                status=status.HTTP_403_FORBIDDEN,
            )
        new_status = request.data.get("status")
        if new_status not in ("pendiente", "pagado"):
            return Response({"detail": "Estado inválido"}, status=status.HTTP_400_BAD_REQUEST)
        with transaction.atomic():
            # solo el estado: guardar la liquidación entera pisaba lo que un recálculo
            # cambiara en el medio (los km sin registrar)
            services.lock_vehicles(settlement.vehicle_id)
            settlement.refresh_from_db()
            settlement.status = new_status
            settlement.status_updated_by = request.user
            settlement.save(update_fields=["status", "status_updated_by"])
            services.invalidate_vehicle_dashboard(settlement.vehicle_id)
            return Response(SettlementSerializer(settlement).data)

    @action(detail=True, methods=["patch"], url_path="details/(?P<detail_id>[^/.]+)/mark_paid")
    def mark_detail_paid(self, request, pk=None, detail_id=None):
        settlement = self.get_object()
        # Solo quien registró la carga puede marcar quién pagó
        if settlement.fuel_load.loaded_by_id != request.user.id:
            return Response(
                {"detail": "Solo quien registró la carga puede marcar los pagos"},
                status=status.HTTP_403_FORBIDDEN,
            )
        paid = bool(request.data.get("paid", True))
        with transaction.atomic():
            # con el vehículo bloqueado ningún recálculo puede borrar y
            # recrear las partes en el medio. Antes, guardar una parte que el
            # recálculo ya había borrado la volvía a insertar (parte repetida).
            services.lock_vehicles(settlement.vehicle_id)
            settlement.refresh_from_db()
            detail = settlement.details.filter(id=detail_id).first()
            if not detail:
                return Response(
                    {"detail": "Detalle no encontrado"}, status=status.HTTP_404_NOT_FOUND
                )
            if detail.paid == paid:
                # ya estaba así: no se pisa lo que destildar tiene que restaurar
                return Response(SettlementSerializer(settlement).data)
            if paid:
                # se guarda lo pagado hasta ahora, para que destildar lo restaure
                detail.prev_paid_amount = detail.paid_amount
                detail.prev_paid_at = detail.paid_at
                detail.prev_paid_by_id = detail.paid_by_id
                # lo que pagó: contra esto se comparan los recálculos
                detail.paid_amount = detail.amount_owed
                detail.paid_at = timezone.now()
                detail.paid_by = request.user
            else:
                detail.paid_amount = detail.prev_paid_amount
                detail.paid_at = detail.prev_paid_at
                detail.paid_by_id = detail.prev_paid_by_id
                detail.prev_paid_amount = detail.prev_paid_at = detail.prev_paid_by_id = None
            detail.paid = paid
            # update_fields: si la fila ya no existiera, falla en vez de insertarla
            detail.save(
                update_fields=[
                    "paid",
                    "paid_amount",
                    "paid_at",
                    "paid_by",
                    "prev_paid_amount",
                    "prev_paid_at",
                    "prev_paid_by",
                ]
            )
            services.invalidate_vehicle_dashboard(settlement.vehicle_id)
            return Response(SettlementSerializer(settlement).data)


class NotificationViewSet(viewsets.ReadOnlyModelViewSet):
    """Notificaciones in-app del usuario (todo scoped a request.user:
    nadie puede leer ni marcar las de otro)."""

    serializer_class = NotificationSerializer
    permission_classes = [permissions.IsAuthenticated]

    def get_queryset(self):
        qs = Notification.objects.filter(recipient=self.request.user)
        vehicle_id = self.request.query_params.get("vehicle")
        if vehicle_id:
            # Solo las notificaciones del vehículo en el que el usuario está parado
            qs = qs.filter(vehicle_id=vehicle_id)
            vehicle = Vehicle.objects.filter(id=vehicle_id).first()
            if vehicle:
                last_settlement = (
                    Settlement.objects.filter(vehicle=vehicle)
                    .order_by("-period_end_km", "-id")
                    .first()
                )
                if last_settlement:
                    # Último período cerrado + período actual (sin cerrar)
                    allowed_ranges = []
                    # período actual empieza desde donde terminó la última liquidación
                    allowed_ranges.append((last_settlement.period_end_km, None))
                    # último período cerrado
                    allowed_ranges.append(
                        (last_settlement.period_start_km, last_settlement.period_end_km)
                    )
                    # Mantener solo notificaciones relacionadas a viajes/cargas dentro de
                    # esos rangos
                    # Las notificaciones guardan vehicle_id; cruzamos con viajes/cargas
                    trip_ids_in_range = set(
                        Trip.objects.filter(vehicle=vehicle)
                        .filter(
                            models.Q(end_km__gt=last_settlement.period_end_km)
                            | models.Q(
                                start_km__gte=last_settlement.period_start_km,
                                end_km__lte=last_settlement.period_end_km,
                            )
                        )
                        .values_list("id", flat=True)
                    )
                    fuel_ids_in_range = set(
                        FuelLoad.objects.filter(vehicle=vehicle)
                        .filter(models.Q(odometer_km__gte=last_settlement.period_start_km))
                        .filter(
                            models.Q(odometer_km__lte=last_settlement.period_end_km)
                            | models.Q(id=last_settlement.fuel_load_id)
                            | models.Q(odometer_km__gte=last_settlement.period_end_km)
                        )
                        .values_list("id", flat=True)
                    )
                    # Más simple: incluir todo lo creado después del inicio del último
                    # período cerrado
                    qs = qs.filter(
                        models.Q(record_id__in=trip_ids_in_range, kind="trip")
                        | models.Q(record_id__in=fuel_ids_in_range, kind="fuel")
                        | models.Q(kind="fuel", record_id=last_settlement.fuel_load_id)
                    )
        return qs

    def list(self, request, *args, **kwargs):
        # Paginado para que la vista de "ver todas" pueda seguir bajando: la
        # campana pide una porción chica y esa vista pide tandas de 25.
        limit = min(int(request.query_params.get("limit", 20)), 100)
        offset = max(int(request.query_params.get("offset", 0)), 0)
        queryset = self.get_queryset()[offset : offset + limit]
        serializer = self.get_serializer(queryset, many=True)
        return Response(serializer.data)

    @action(detail=False, methods=["get"], url_path="unread_count")
    def unread_count(self, request, *args, **kwargs):
        count = self.get_queryset().filter(is_read=False).count()
        return Response({"count": count})

    @action(detail=True, methods=["post"], url_path="read")
    def mark_read(self, request, pk=None, *args, **kwargs):
        notification = self.get_object()
        if not notification.is_read:
            notification.is_read = True
            notification.save(update_fields=["is_read"])
        return Response(status=status.HTTP_204_NO_CONTENT)

    @action(detail=False, methods=["post"], url_path="read_all")
    def mark_all_read(self, request, *args, **kwargs):
        self.get_queryset().filter(is_read=False).update(is_read=True)
        return Response(status=status.HTTP_204_NO_CONTENT)
