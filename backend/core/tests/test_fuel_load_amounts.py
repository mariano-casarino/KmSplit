"""M-11: una carga con monto o litros en cero o negativos arma una liquidación
absurda (cada uno "debe" plata negativa) y rompe la estimación del período.

El monto es obligatorio y mínimo $0,01. Los litros siguen siendo opcionales,
pero si se cargan, mínimo 0,01.
"""

from decimal import Decimal

import pytest
from django.core.exceptions import ValidationError
from rest_framework.test import APIClient

from core.models import FuelLoad, Settlement
from core.serializers import FuelLoadSerializer
from core.tests.helpers import assert_parts_sum_total

pytestmark = pytest.mark.django_db

MONTO_INVALIDO = "El monto tiene que ser mayor a cero."
LITROS_INVALIDOS = "Los litros tienen que ser mayores a cero."


def auth_client(user):
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def post_load(client, vehicle, **fields):
    data = {
        "vehicle": vehicle.id,
        "load_date": "2026-07-10",
        "odometer_km": 1100,
        "amount": "3000.00",
    }
    data.update(fields)
    return client.post("/api/fuel-loads/", data, format="json")


class TestCreate:
    def test_negative_amount_and_liters_are_rejected(self, family, vehicle):
        client = auth_client(family["owner"])

        response = post_load(client, vehicle, amount="-5000.00", liters="-3.00")

        assert response.status_code == 400
        assert response.data["amount"] == [MONTO_INVALIDO]
        assert response.data["liters"] == [LITROS_INVALIDOS]
        assert not FuelLoad.objects.exists()
        assert not Settlement.objects.exists()
        vehicle.refresh_from_db()
        assert vehicle.current_km == 1000

    def test_zero_amount_is_rejected(self, family, vehicle):
        response = post_load(auth_client(family["owner"]), vehicle, amount="0.00")

        assert response.status_code == 400
        assert response.data["amount"] == [MONTO_INVALIDO]
        assert not FuelLoad.objects.exists()

    def test_zero_liters_are_rejected(self, family, vehicle):
        response = post_load(auth_client(family["owner"]), vehicle, liters="0.00")

        assert response.status_code == 400
        assert response.data["liters"] == [LITROS_INVALIDOS]
        assert not FuelLoad.objects.exists()

    def test_liters_stay_optional(self, family, vehicle):
        client = auth_client(family["owner"])

        without = post_load(client, vehicle)
        assert without.status_code == 201, without.data
        with_null = post_load(client, vehicle, odometer_km=1200, liters=None)
        assert with_null.status_code == 201, with_null.data

        for settlement in Settlement.objects.all():
            assert_parts_sum_total(settlement)

    def test_minimum_liters_are_accepted(self, family, vehicle):
        response = post_load(auth_client(family["owner"]), vehicle, liters="0.01")

        assert response.status_code == 201, response.data
        assert_parts_sum_total(Settlement.objects.get())


class TestMinimumAmount:
    """El borde exacto, sin pasar por la API: un centavo entre tres todavía no
    se reparte bien (eso lo arregla M-08)."""

    def data(self, vehicle, **fields):
        data = {
            "vehicle": vehicle.id,
            "load_date": "2026-07-10",
            "odometer_km": 1100,
            "amount": "0.01",
        }
        data.update(fields)
        return data

    def test_one_cent_is_accepted(self, family, vehicle, rf):
        request = rf.post("/api/fuel-loads/")
        request.user = family["owner"]
        serializer = FuelLoadSerializer(data=self.data(vehicle), context={"request": request})

        assert serializer.is_valid(), serializer.errors

    def test_below_one_cent_is_rejected(self, family, vehicle, rf):
        request = rf.post("/api/fuel-loads/")
        request.user = family["owner"]
        serializer = FuelLoadSerializer(
            data=self.data(vehicle, amount="0.00", liters="0.00"),
            context={"request": request},
        )

        assert not serializer.is_valid()
        assert serializer.errors["amount"] == [MONTO_INVALIDO]
        assert serializer.errors["liters"] == [LITROS_INVALIDOS]


class TestEdit:
    def test_editing_the_last_load_to_zero_is_rejected(self, family, vehicle):
        client = auth_client(family["owner"])
        created = post_load(client, vehicle, liters="40.00")
        assert created.status_code == 201, created.data
        load_id = created.data["id"]

        response = client.patch(
            f"/api/fuel-loads/{load_id}/",
            {"amount": "0.00", "liters": "-1.00"},
            format="json",
        )

        assert response.status_code == 400
        assert response.data["amount"] == [MONTO_INVALIDO]
        assert response.data["liters"] == [LITROS_INVALIDOS]
        load = FuelLoad.objects.get(id=load_id)
        assert load.amount == Decimal("3000.00")
        assert load.liters == Decimal("40.00")
        settlement = Settlement.objects.get(fuel_load=load)
        assert settlement.total_amount == Decimal("3000.00")
        assert_parts_sum_total(settlement)

    def test_clearing_liters_is_allowed(self, family, vehicle):
        client = auth_client(family["owner"])
        load_id = post_load(client, vehicle, liters="40.00").data["id"]

        response = client.patch(f"/api/fuel-loads/{load_id}/", {"liters": None}, format="json")

        assert response.status_code == 200, response.data
        assert FuelLoad.objects.get(id=load_id).liters is None


class TestModel:
    """El admin de Django valida con el modelo, no con el serializer."""

    def test_model_rejects_zero_amount_and_liters(self, family, vehicle):
        load = FuelLoad(
            vehicle=vehicle,
            loaded_by=family["owner"],
            load_date="2026-07-10",
            odometer_km=1100,
            amount=Decimal("0.00"),
            liters=Decimal("0.00"),
        )

        with pytest.raises(ValidationError) as excinfo:
            load.full_clean()

        assert excinfo.value.message_dict["amount"] == [MONTO_INVALIDO]
        assert excinfo.value.message_dict["liters"] == [LITROS_INVALIDOS]
