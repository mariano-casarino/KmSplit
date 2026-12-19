"""M-06: el km actual del vehículo es el inicio del próximo período.

Una vez que hay liquidaciones, cambiarlo a mano cobra dos veces los mismos km
(si baja) o deja km sin repartir (si sube). Por eso solo se puede editar antes
de la primera carga; después se actualiza solo con cada carga.
"""

import pytest
from rest_framework.test import APIClient

from core.models import Settlement, SettlementDetail
from core.tests.helpers import assert_parts_sum_total

pytestmark = pytest.mark.django_db

KM_NO_EDITABLE = (
    "Los km se actualizan solos con cada carga. "
    "Si el km de la última carga quedó mal, editá esa carga."
)


def auth_client(user):
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def add_trip(client, vehicle, start_km, end_km):
    response = client.post(
        "/api/trips/",
        {
            "vehicle": vehicle.id,
            "trip_date": "2026-07-05",
            "start_km": start_km,
            "end_km": end_km,
        },
        format="json",
    )
    assert response.status_code == 201, response.data
    return response


def add_fuel_load(client, vehicle, odometer_km, amount="3000.00"):
    response = client.post(
        "/api/fuel-loads/",
        {
            "vehicle": vehicle.id,
            "load_date": "2026-07-10",
            "odometer_km": odometer_km,
            "amount": amount,
        },
        format="json",
    )
    assert response.status_code == 201, response.data
    return response


class TestCurrentKmWithSettlements:
    def test_lowering_km_after_a_load_is_rejected(self, family, vehicle):
        owner = auth_client(family["owner"])
        add_trip(owner, vehicle, 1000, 1100)
        add_fuel_load(owner, vehicle, 1100)

        response = owner.patch(f"/api/vehicles/{vehicle.id}/", {"current_km": 1000}, format="json")

        assert response.status_code == 400
        assert response.data["current_km"] == [KM_NO_EDITABLE]
        vehicle.refresh_from_db()
        assert vehicle.current_km == 1100

    def test_raising_km_after_a_load_is_rejected(self, family, vehicle):
        owner = auth_client(family["owner"])
        add_fuel_load(owner, vehicle, 1100)

        response = owner.patch(f"/api/vehicles/{vehicle.id}/", {"current_km": 1300}, format="json")

        assert response.status_code == 400
        vehicle.refresh_from_db()
        assert vehicle.current_km == 1100

    def test_next_period_does_not_charge_the_same_km_twice(self, family, vehicle):
        """El caso reproducido en la auditoría: 1000→1100 liquidado, se intenta
        volver el km a 1000 y la próxima carga es en 1200."""
        owner = auth_client(family["owner"])
        add_trip(owner, vehicle, 1000, 1100)
        add_fuel_load(owner, vehicle, 1100)

        owner.patch(f"/api/vehicles/{vehicle.id}/", {"current_km": 1000}, format="json")
        add_fuel_load(owner, vehicle, 1200)

        first = Settlement.objects.get(period_end_km=1100)
        second = Settlement.objects.get(period_end_km=1200)
        assert (second.period_start_km, second.period_end_km) == (1100, 1200)
        assert (
            SettlementDetail.objects.get(settlement=first, user=family["owner"]).registered_km
            == 100
        )
        assert (
            SettlementDetail.objects.get(settlement=second, user=family["owner"]).registered_km == 0
        )
        assert_parts_sum_total(first)
        assert_parts_sum_total(second)

    def test_sending_the_same_km_still_works(self, family, vehicle):
        """El front de hoy manda siempre el km al guardar el nombre: si no
        cambia, se acepta."""
        owner = auth_client(family["owner"])
        add_fuel_load(owner, vehicle, 1100)

        response = owner.patch(
            f"/api/vehicles/{vehicle.id}/",
            {"name": "Fiesta nuevo", "current_km": 1100},
            format="json",
        )

        assert response.status_code == 200
        assert response.data["name"] == "Fiesta nuevo"
        assert response.data["current_km"] == 1100

    def test_km_is_not_editable_after_a_load(self, family, vehicle):
        owner = auth_client(family["owner"])
        assert owner.get(f"/api/vehicles/{vehicle.id}/").data["current_km_editable"] is True

        add_fuel_load(owner, vehicle, 1100)

        assert owner.get(f"/api/vehicles/{vehicle.id}/").data["current_km_editable"] is False
        dashboard = owner.get(f"/api/vehicles/{vehicle.id}/dashboard/").data
        assert dashboard["vehicle"]["current_km_editable"] is False

    def test_editing_the_last_load_still_moves_the_km(self, family, vehicle):
        """La forma de corregir un km mal cargado: editar la última carga."""
        owner = auth_client(family["owner"])
        response = add_fuel_load(owner, vehicle, 1100)

        fix = owner.patch(
            f"/api/fuel-loads/{response.data['id']}/", {"odometer_km": 1090}, format="json"
        )

        assert fix.status_code == 200, fix.data
        vehicle.refresh_from_db()
        assert vehicle.current_km == 1090


class TestCurrentKmBeforeFirstLoad:
    def test_km_is_editable_with_trips_but_no_loads(self, family, vehicle):
        owner = auth_client(family["owner"])
        add_trip(owner, vehicle, 1000, 1050)

        response = owner.patch(f"/api/vehicles/{vehicle.id}/", {"current_km": 900}, format="json")

        assert response.status_code == 200
        assert response.data["current_km"] == 900
        assert response.data["current_km_editable"] is True
