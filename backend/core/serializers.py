from rest_framework import serializers

from .models import (
    FUEL_AMOUNT_MIN_MESSAGE,
    FUEL_LITERS_MIN_MESSAGE,
    FuelLoad,
    Group,
    GroupMembership,
    Notification,
    Settlement,
    SettlementDetail,
    Trip,
    Vehicle,
)
from .services import used_equal_split
from .validators import validate_image_data_uri


def _request_user(serializer):
    """Usuario autenticado del request del contexto, o None."""
    request = serializer.context.get("request")
    user = getattr(request, "user", None)
    return user if user is not None and user.is_authenticated else None


def _own_groups(user):
    """Grupos donde el usuario es integrante activo."""
    if user is None:
        return Group.objects.none()
    return Group.objects.filter(members__user=user, members__is_active=True).distinct()


def _own_vehicles(user):
    """Vehículos de los grupos donde el usuario es integrante activo."""
    if user is None:
        return Vehicle.objects.none()
    return Vehicle.objects.filter(
        group__members__user=user, group__members__is_active=True
    ).distinct()


class OwnVehicleFieldMixin:
    """`vehicle` solo acepta vehículos de los grupos del usuario: un id ajeno
    responde igual que uno inexistente, sin datos del otro grupo. Al editar,
    el vehículo no se puede cambiar (se ignora si viene en el body)."""

    def get_fields(self):
        fields = super().get_fields()
        if self.instance is not None:
            fields["vehicle"] = serializers.PrimaryKeyRelatedField(read_only=True)
        else:
            fields["vehicle"].queryset = _own_vehicles(_request_user(self))
        return fields


class GroupMembershipSerializer(serializers.ModelSerializer):
    user_name = serializers.CharField(source="user.name", read_only=True)
    user_email = serializers.CharField(source="user.email", read_only=True)
    user_avatar = serializers.CharField(source="user.avatar_url", read_only=True)

    class Meta:
        model = GroupMembership
        fields = [
            "id",
            "user",
            "user_name",
            "user_email",
            "user_avatar",
            "role",
            "is_active",
            "joined_at",
        ]
        read_only_fields = ["id", "joined_at", "is_active"]


class GroupSerializer(serializers.ModelSerializer):
    members = GroupMembershipSerializer(many=True, read_only=True)

    class Meta:
        model = Group
        fields = ["id", "name", "avatar_url", "invite_code", "created_by", "created_at", "members"]
        read_only_fields = ["id", "invite_code", "created_by", "created_at"]

    def validate_avatar_url(self, value):
        """Foto del grupo como data URI (base64). Vacío = sin foto. Misma
        validación que el avatar del usuario y la foto del vehículo."""
        return validate_image_data_uri(value)

    def create(self, validated_data):
        user = self.context["request"].user
        group = Group.objects.create(created_by=user, **validated_data)
        # quien crea el grupo queda como owner automáticamente
        GroupMembership.objects.create(group=group, user=user, role="owner")
        return group


class JoinGroupSerializer(serializers.Serializer):
    invite_code = serializers.CharField()

    def validate_invite_code(self, value):
        try:
            # a un grupo archivado (M-13) no se une nadie
            self.group = Group.objects.get(invite_code=value, archived_at__isnull=True)
        except Group.DoesNotExist:
            raise serializers.ValidationError("Código de invitación inválido") from None
        return value


class VehicleSerializer(serializers.ModelSerializer):
    # El km actual es el inicio del próximo período: con liquidaciones ya no se
    # edita a mano (cobraría dos veces los mismos km o dejaría km sin repartir).
    current_km_editable = serializers.SerializerMethodField()

    class Meta:
        model = Vehicle
        fields = [
            "id",
            "group",
            "name",
            "fuel_type",
            "photo_url",
            "current_km",
            "current_km_editable",
            "split_unassigned_km_all_members",
            "created_at",
        ]
        read_only_fields = ["id", "created_at"]

    def get_current_km_editable(self, obj):
        return not obj.settlements.exists()

    def validate_current_km(self, value):
        """Mandar el mismo valor se acepta: el front lo manda siempre al guardar."""
        vehicle = self.instance
        if vehicle is not None and value != vehicle.current_km and vehicle.settlements.exists():
            raise serializers.ValidationError(
                "Los km se actualizan solos con cada carga. "
                "Si el km de la última carga quedó mal, editá esa carga."
            )
        return value

    def get_fields(self):
        # Solo se crean vehículos en grupos propios (un id ajeno responde igual
        # que uno inexistente) y un vehículo no se puede mudar de grupo.
        fields = super().get_fields()
        if self.instance is not None:
            fields["group"] = serializers.PrimaryKeyRelatedField(read_only=True)
        else:
            fields["group"].queryset = _own_groups(_request_user(self))
        return fields

    def validate_photo_url(self, value):
        """La foto del vehículo se guarda como data URI (base64). Vacío = sin
        foto. La validación vive en core.validators (se comparte con el avatar
        de perfil del usuario)."""
        return validate_image_data_uri(value)


class TripSerializer(OwnVehicleFieldMixin, serializers.ModelSerializer):
    class Meta:
        model = Trip
        fields = [
            "id",
            "vehicle",
            "user",
            "settlement",
            "trip_date",
            "start_km",
            "end_km",
            "km_traveled",
            "edited_by",
            "created_at",
            "updated_at",
        ]
        read_only_fields = [
            "id",
            "user",
            "km_traveled",
            "settlement",
            "edited_by",
            "created_at",
            "updated_at",
        ]

    def validate(self, data):
        vehicle = data.get("vehicle", getattr(self.instance, "vehicle", None))
        start_km = data.get("start_km", getattr(self.instance, "start_km", None))
        end_km = data.get("end_km", getattr(self.instance, "end_km", None))

        if start_km is not None and end_km is not None and end_km <= start_km:
            raise serializers.ValidationError("El km final debe ser mayor al km inicial")

        if vehicle and start_km is not None and end_km is not None:
            overlapping = Trip.objects.filter(
                vehicle=vehicle, start_km__lt=end_km, end_km__gt=start_km
            )
            if self.instance:
                overlapping = overlapping.exclude(pk=self.instance.pk)
            conflict = overlapping.select_related("user").first()
            if conflict:
                raise serializers.ValidationError(
                    f"Los km se superponen con un viaje de {conflict.user.name}"
                    f"({conflict.start_km}-{conflict.end_km} km). Revisá el historial."
                )

        return data


class FuelLoadSerializer(OwnVehicleFieldMixin, serializers.ModelSerializer):
    class Meta:
        model = FuelLoad
        fields = [
            "id",
            "vehicle",
            "loaded_by",
            "load_date",
            "odometer_km",
            "amount",
            "liters",
            "created_at",
        ]
        read_only_fields = ["id", "loaded_by", "created_at"]
        # DRF toma el mínimo de los validadores del modelo pero no su mensaje
        extra_kwargs = {
            "amount": {"error_messages": {"min_value": FUEL_AMOUNT_MIN_MESSAGE}},
            "liters": {"error_messages": {"min_value": FUEL_LITERS_MIN_MESSAGE}},
        }

    def validate_odometer_km(self, value):
        """El odómetro de una carga nunca puede ir en retroceso.

        Al crear, la referencia es vehicle.current_km (el último checkpoint), así
        que el km debe ser mayor. Al editar la ÚLTIMA carga, la referencia pasa a
        ser el km de INICIO de su liquidación (period_start_km): así se permite
        mantener el mismo odómetro (al tocar solo el monto, por ejemplo) pero se
        sigue rechazando que baje por debajo del checkpoint previo a esa carga."""
        if value is None:
            return value

        vehicle = None
        if self.instance is not None:
            vehicle = self.instance.vehicle
        else:
            vehicle_id = self.initial_data.get("vehicle")
            if vehicle_id:
                # mismo queryset que el campo: con un vehículo ajeno no se
                # valida acá (falla `vehicle`) y su km no aparece en el error
                vehicle = self.fields["vehicle"].queryset.filter(id=vehicle_id).first()

        if vehicle is None:
            return value

        base_km = vehicle.current_km
        message = f"El km del odómetro debe ser mayor al último registro ({base_km} km)."

        if self.instance is not None:
            settlement = Settlement.objects.filter(fuel_load=self.instance).first()
            if settlement is not None:
                base_km = settlement.period_start_km
                message = (
                    f"El km del odómetro no puede ser menor ni igual al inicio de "
                    f"esta liquidación ({base_km} km)."
                )

        if value <= base_km:
            raise serializers.ValidationError(message)
        return value


class NotificationSerializer(serializers.ModelSerializer):
    actor_name = serializers.SerializerMethodField()
    vehicle_id = serializers.IntegerField(read_only=True, allow_null=True)

    class Meta:
        model = Notification
        fields = [
            "id",
            "kind",
            "actor_name",
            "message",
            "link",
            "record_id",
            "vehicle_id",
            "is_read",
            "created_at",
        ]
        read_only_fields = fields

    def get_actor_name(self, obj):
        return obj.actor.name if obj.actor else ""


class SettlementDetailSerializer(serializers.ModelSerializer):
    user_name = serializers.CharField(source="user.name", read_only=True)
    paid_by_name = serializers.CharField(source="paid_by.name", read_only=True)

    class Meta:
        model = SettlementDetail
        fields = [
            "id",
            "user",
            "user_name",
            "registered_km",
            "unassigned_km_share",
            "km_driven",
            "percentage",
            "amount_owed",
            "paid",
            "paid_amount",
            "paid_at",
            "paid_by",
            "paid_by_name",
        ]


class SettlementSerializer(serializers.ModelSerializer):
    details = SettlementDetailSerializer(many=True, read_only=True)
    load_date = serializers.DateField(source="fuel_load.load_date", read_only=True)
    loaded_by = serializers.IntegerField(source="fuel_load.loaded_by_id", read_only=True)
    loaded_by_name = serializers.CharField(source="fuel_load.loaded_by.name", read_only=True)
    equal_split = serializers.SerializerMethodField()

    class Meta:
        model = Settlement
        fields = [
            "id",
            "vehicle",
            "fuel_load",
            "period_start_km",
            "period_end_km",
            "total_amount",
            "unassigned_km",
            "status",
            "status_updated_by",
            "created_at",
            "load_date",
            "loaded_by",
            "loaded_by_name",
            "details",
            "equal_split",
        ]
        read_only_fields = fields

    def get_equal_split(self, obj):
        """True si no manejó ningún integrante y los km sin registrar se
        repartieron en partes iguales (M-09)."""
        return used_equal_split(obj, list(obj.details.all()))
