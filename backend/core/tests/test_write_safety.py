"""M-07: escrituras completas o nada, efectos externos después del commit y
restricciones de km en la base."""

from decimal import Decimal
from unittest import mock

import pytest
from django.core.cache import cache
from django.db import IntegrityError, transaction
from rest_framework.test import APIClient

from core import services
from core.models import FuelLoad, Notification, Settlement, SettlementDetail, Trip, Vehicle
from core.serializers import TripSerializer

pytestmark = pytest.mark.django_db


def client_for(user, raise_errors=True):
    client = APIClient(raise_request_exception=raise_errors)
    client.force_authenticate(user=user)
    return client


def post_trip(client, vehicle, start_km, end_km):
    return client.post(
        "/api/trips/",
        {
            "vehicle": vehicle.id,
            "trip_date": "2026-07-01",
            "start_km": start_km,
            "end_km": end_km,
        },
        format="json",
    )


def post_fuel_load(client, vehicle, odometer_km, amount="10000.00"):
    return client.post(
        "/api/fuel-loads/",
        {
            "vehicle": vehicle.id,
            "load_date": "2026-07-10",
            "odometer_km": odometer_km,
            "amount": amount,
            "liters": "20.00",
        },
        format="json",
    )


@pytest.fixture
def settled(family, vehicle):
    """Un período (1000, 1100) de $10.000 con viajes de Mariano y Lucía."""
    Trip.objects.create(
        vehicle=vehicle, user=family["owner"], trip_date="2026-07-01", start_km=1000, end_km=1040
    )
    Trip.objects.create(
        vehicle=vehicle, user=family["admin"], trip_date="2026-07-01", start_km=1040, end_km=1070
    )
    fuel_load = FuelLoad.objects.create(
        vehicle=vehicle,
        loaded_by=family["owner"],
        load_date="2026-07-10",
        odometer_km=1100,
        amount=Decimal("10000.00"),
    )
    return services.create_settlement_for_fuel_load(fuel_load)


def snapshot(settlement):
    settlement.refresh_from_db()
    return settlement.unassigned_km, sorted(
        SettlementDetail.objects.filter(settlement=settlement).values_list("user_id", "amount_owed")
    )


def fail_recalculation(monkeypatch):
    """El recálculo falla después de borrar las partes viejas."""

    def boom(units):
        raise RuntimeError("falla simulada del recálculo")

    monkeypatch.setattr(services, "_hundredths", boom)


class TestAllOrNothing:
    def test_a_failed_recalculation_leaves_everything_as_it_was(
        self, family, vehicle, settled, monkeypatch
    ):
        before = snapshot(settled)
        fail_recalculation(monkeypatch)

        response = post_trip(client_for(family["member"], raise_errors=False), vehicle, 1070, 1100)

        assert response.status_code == 500
        assert not Trip.objects.filter(vehicle=vehicle, start_km=1070).exists()
        assert snapshot(settled) == before

    def test_a_failed_trip_deletion_keeps_the_trip(self, family, vehicle, settled, monkeypatch):
        trip = Trip.objects.get(vehicle=vehicle, user=family["admin"])
        before = snapshot(settled)
        fail_recalculation(monkeypatch)

        response = client_for(family["admin"], raise_errors=False).delete(f"/api/trips/{trip.id}/")

        assert response.status_code == 500
        assert Trip.objects.filter(pk=trip.pk).exists()
        assert snapshot(settled) == before

    def test_a_failed_fuel_load_leaves_no_settlement(self, family, vehicle, monkeypatch):
        fail_recalculation(monkeypatch)

        response = post_fuel_load(client_for(family["owner"], raise_errors=False), vehicle, 1100)

        assert response.status_code == 500
        assert not FuelLoad.objects.filter(vehicle=vehicle).exists()
        assert not Settlement.objects.filter(vehicle=vehicle).exists()
        vehicle.refresh_from_db()
        assert vehicle.current_km == 1000


class TestAfterCommit:
    """Cache, notificaciones y backup a Sheets van después del commit."""

    def test_nothing_leaves_before_the_commit(
        self, family, vehicle, django_capture_on_commit_callbacks
    ):
        client = client_for(family["owner"])
        client.get(f"/api/vehicles/{vehicle.id}/dashboard/")
        key = services.dashboard_cache_key(vehicle.id)
        assert cache.get(key) is not None

        with django_capture_on_commit_callbacks() as callbacks:
            response = post_trip(client, vehicle, 1000, 1050)
            assert response.status_code == 201
            # todavía dentro de la transacción: nada salió
            assert Notification.objects.count() == 0
            assert cache.get(key) is not None
        assert callbacks

        for callback in callbacks:
            callback()
        assert Notification.objects.filter(kind="trip").count() == 2
        assert cache.get(key) is None

    def test_a_failed_write_sends_nothing(
        self, family, vehicle, settled, monkeypatch, settings, django_capture_on_commit_callbacks
    ):
        # fijo el filtro de grupo para no depender de SHEETS_GROUP_NAME del .env
        settings.SHEETS_GROUP_NAME = "Familia Test"
        client = client_for(family["member"], raise_errors=False)
        client.get(f"/api/vehicles/{vehicle.id}/dashboard/")
        fail_recalculation(monkeypatch)

        with (
            mock.patch("core.signals.notify_sheets") as sheets,
            django_capture_on_commit_callbacks(execute=True),
        ):
            response = post_trip(client, vehicle, 1070, 1100)

        assert response.status_code == 500
        sheets.assert_not_called()
        assert Notification.objects.count() == 0
        assert cache.get(services.dashboard_cache_key(vehicle.id)) is not None


class TestKmRangesInTheDatabase:
    """Rangos semiabiertos [inicio, fin): un viaje o un período puede empezar
    justo donde termina el anterior (por ejemplo, 15000-15055 y 15055-15120)."""

    def create_trip(self, vehicle, user, start_km, end_km):
        return Trip.objects.create(
            vehicle=vehicle, user=user, trip_date="2026-07-01", start_km=start_km, end_km=end_km
        )

    def test_consecutive_trips_are_allowed(self, family, vehicle):
        self.create_trip(vehicle, family["owner"], 15000, 15055)
        self.create_trip(vehicle, family["admin"], 15055, 15120)

        assert Trip.objects.filter(vehicle=vehicle).count() == 2

    def test_consecutive_trips_through_the_api(self, family, vehicle):
        client = client_for(family["owner"])

        assert post_trip(client, vehicle, 15000, 15055).status_code == 201
        assert post_trip(client, vehicle, 15055, 15120).status_code == 201

    def test_overlapping_trips_are_rejected(self, family, vehicle):
        self.create_trip(vehicle, family["owner"], 15000, 15055)

        with pytest.raises(IntegrityError), transaction.atomic():
            self.create_trip(vehicle, family["admin"], 15054, 15120)

    def test_the_same_km_in_another_vehicle_is_fine(self, family, vehicle):
        other = Vehicle.objects.create(group=family["group"], name="Otro", current_km=1000)
        self.create_trip(vehicle, family["owner"], 15000, 15055)
        self.create_trip(other, family["owner"], 15000, 15055)

    def settlement(self, vehicle, loader, start_km, end_km):
        fuel_load = FuelLoad.objects.create(
            vehicle=vehicle,
            loaded_by=loader,
            load_date="2026-07-10",
            odometer_km=end_km,
            amount=Decimal("1000.00"),
        )
        return Settlement.objects.create(
            vehicle=vehicle,
            fuel_load=fuel_load,
            period_start_km=start_km,
            period_end_km=end_km,
            total_amount=fuel_load.amount,
        )

    def test_consecutive_periods_are_allowed(self, family, vehicle):
        self.settlement(vehicle, family["owner"], 1000, 1100)
        self.settlement(vehicle, family["owner"], 1100, 1200)

    def test_overlapping_periods_are_rejected(self, family, vehicle):
        self.settlement(vehicle, family["owner"], 1000, 1100)

        with pytest.raises(IntegrityError), transaction.atomic():
            self.settlement(vehicle, family["owner"], 1000, 1200)


class TestConstraintErrorsAreClear:
    """Si igual salta la restricción, la API responde 409 con un mensaje que
    los formularios ya muestran: nunca 500."""

    def test_overlapping_trip(self, family, vehicle, monkeypatch):
        client = client_for(family["owner"])
        assert post_trip(client, vehicle, 1000, 1100).status_code == 201
        # como si la validación no la hubiera visto (otra request en el medio)
        monkeypatch.setattr(TripSerializer, "validate", lambda self, data: data)

        response = post_trip(client, vehicle, 1050, 1150)

        assert response.status_code == 409
        assert "se superponen" in response.data["non_field_errors"][0]
        assert Trip.objects.filter(vehicle=vehicle).count() == 1

    def test_overlapping_period(self, family, vehicle):
        client = client_for(family["owner"])
        assert post_fuel_load(client, vehicle, 1100).status_code == 201
        # como si el checkpoint no se hubiera enterado de la carga anterior
        Vehicle.objects.filter(pk=vehicle.pk).update(current_km=1000)

        response = post_fuel_load(client, vehicle, 1200)

        assert response.status_code == 409
        assert "otra carga" in response.data["odometer_km"][0]
        assert FuelLoad.objects.filter(vehicle=vehicle).count() == 1
        vehicle.refresh_from_db()
        assert vehicle.current_km == 1000

    def test_any_other_integrity_error(self, family):
        from core.exceptions import api_exception_handler

        response = api_exception_handler(IntegrityError("otra"), {"view": None})

        assert response.status_code == 409
        assert "choca con otros datos" in response.data["detail"]
