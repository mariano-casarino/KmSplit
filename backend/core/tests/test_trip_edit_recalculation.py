"""Editar un viaje recalcula también los períodos que tocaba antes.

Antes se recalculaba el período al que apuntaba el viaje y los que toca el
rango nuevo, pero no los que tocaba el rango viejo. Un viaje cargado antes de
la carga que cerró su período (lo normal) o que cruza un límite no apunta a
ningún período: si se corregía hacia otro, el que dejaba quedaba cobrando km
que ya no estaban.
"""

from decimal import Decimal

import pytest
from django.core.cache import cache
from django.db import connection, transaction
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from core import services
from core.models import Settlement, SettlementDetail, Trip
from core.tests.test_km_ranges import (
    assert_one_row_at_a_time,
    assert_parts_add_up,
    client_for,
    post_fuel_load,
    post_trip,
)

pytestmark = pytest.mark.django_db


class _Rollback(Exception):
    pass


def snapshot(vehicle):
    """Todo lo que guarda cada liquidación del vehículo, por persona."""
    result = {}
    for settlement in Settlement.objects.filter(vehicle=vehicle).order_by("period_start_km"):
        details = (
            SettlementDetail.objects.filter(settlement=settlement)
            .order_by("user_id")
            .values_list(
                "user_id",
                "registered_km",
                "unassigned_km_share",
                "km_driven",
                "percentage",
                "amount_owed",
                "was_active_member",
                "paid",
                "paid_amount",
                "paid_at",
                "paid_by_id",
            )
        )
        result[settlement.pk] = (settlement.unassigned_km, settlement.total_amount, list(details))
    return result


def stale_settlements(vehicle):
    """Las liquidaciones cuyo reparto guardado no es el que da un recálculo
    hecho ahora. El recálculo se deshace: no cambia nada."""
    stored = snapshot(vehicle)
    try:
        with transaction.atomic():
            for settlement in Settlement.objects.filter(vehicle=vehicle):
                services.recalculate_settlement(settlement)
            recalculated = snapshot(vehicle)
            raise _Rollback
    except _Rollback:
        pass
    return [pk for pk in stored if stored[pk] != recalculated[pk]]


def unassigned(vehicle):
    return list(
        Settlement.objects.filter(vehicle=vehicle)
        .order_by("period_start_km")
        .values_list("unassigned_km", flat=True)
    )


def edit(trip_id, start_km, end_km, client):
    response = client.patch(
        f"/api/trips/{trip_id}/", {"start_km": start_km, "end_km": end_km}, format="json"
    )
    assert response.status_code == 200, response.data
    return response


@pytest.fixture
def two_periods(family, vehicle):
    """Km sin registrar repartidos entre los 3 integrantes. Los viajes se
    cargan antes de las cargas de nafta, como en la app real, así que no
    apuntan a ningún período.

    [1000, 1100) $10.000: Mariano 1000-1040, Lucía 1060-1100, libre 1040-1060.
    [1100, 1200) $15.000: Lucía 1100-1150, Sofía 1150-1151, libre 1151-1200.
    """
    vehicle.split_unassigned_km_all_members = True
    vehicle.save()
    owner, admin, member = (client_for(family[role]) for role in ("owner", "admin", "member"))

    def build(second_amount="15000.00"):
        ids = {
            "mariano": post_trip(owner, vehicle, 1000, 1040).data["id"],
            "lucia_1": post_trip(admin, vehicle, 1060, 1100).data["id"],
            "lucia_2": post_trip(admin, vehicle, 1100, 1150).data["id"],
            "sofia": post_trip(member, vehicle, 1150, 1151).data["id"],
        }
        assert post_fuel_load(owner, vehicle, 1100, "10000.00").status_code == 201
        assert post_fuel_load(owner, vehicle, 1200, second_amount).status_code == 201
        assert not Trip.objects.filter(vehicle=vehicle, settlement__isnull=False).exists()
        assert stale_settlements(vehicle) == []
        return ids

    return {"build": build, "owner": owner, "owner_user": family["owner"], "vehicle": vehicle}


def second_period(vehicle):
    return Settlement.objects.get(vehicle=vehicle, period_start_km=1100)


class TestEditAndUndo:
    """(a) Editar un viaje y volverlo a su valor deja todas las liquidaciones
    exactamente como estaban."""

    @pytest.mark.parametrize(
        "trip, moved_to, original",
        [
            ("sofia", (1040, 1041), (1150, 1151)),  # del segundo período al primero
            ("lucia_2", (1040, 1060), (1100, 1150)),  # pegado a los dos viajes vecinos
        ],
    )
    def test_back_to_the_original(self, two_periods, trip, moved_to, original):
        ids = two_periods["build"]()
        vehicle, owner = two_periods["vehicle"], two_periods["owner"]
        before = snapshot(vehicle)

        edit(ids[trip], *moved_to, owner)
        assert stale_settlements(vehicle) == []
        assert snapshot(vehicle) != before
        assert_parts_add_up(vehicle)

        edit(ids[trip], *original, owner)
        assert stale_settlements(vehicle) == []
        assert snapshot(vehicle) == before


class TestTripAcrossABoundary:
    """(b) Un viaje que cruza el límite de 1100, editado hacia cada lado."""

    def test_to_each_side_and_back(self, family, vehicle):
        owner, admin, member = (client_for(family[role]) for role in ("owner", "admin", "member"))
        post_trip(owner, vehicle, 1000, 1050)
        crossing_id = post_trip(admin, vehicle, 1080, 1130).data["id"]
        post_trip(member, vehicle, 1150, 1200)
        post_fuel_load(owner, vehicle, 1100)
        post_fuel_load(owner, vehicle, 1200)
        before = snapshot(vehicle)
        assert unassigned(vehicle) == [30, 20]

        # (rango, km sin registrar de cada período después)
        for start_km, end_km, expected in [
            (1080, 1100, [30, 50]),  # queda solo en el primero
            (1100, 1130, [50, 20]),  # queda solo en el segundo
            (1080, 1130, [30, 20]),  # vuelve a cruzar
        ]:
            edit(crossing_id, start_km, end_km, owner)
            assert unassigned(vehicle) == expected
            assert stale_settlements(vehicle) == []
            assert_parts_add_up(vehicle)

        assert snapshot(vehicle) == before


class TestPaidPartsFollowTheToleranceRule:
    """(c) Una parte pagada que cambia por la edición sigue la regla de la
    tolerancia: hasta $0,05 de diferencia sigue pagada; si no, pasa a sin pagar con lo que
    falta o lo que hay que devolver. Lo pagado nunca se pierde."""

    @pytest.mark.parametrize(
        "second_amount, owed_before, owed_after, still_paid",
        [
            # 100 km a $0,15 o $0,18 el km: Lucía pasa de 199/300 a 200/300 del total
            ("15.00", "9.95", "10.00", True),  # $0,05 de diferencia
            ("18.00", "11.94", "12.00", False),  # $0,06: faltan $0,06
        ],
    )
    def test_what_is_missing(
        self, family, two_periods, second_amount, owed_before, owed_after, still_paid
    ):
        ids = two_periods["build"](second_amount)
        vehicle, owner = two_periods["vehicle"], two_periods["owner"]
        settlement = second_period(vehicle)
        lucia = SettlementDetail.objects.get(settlement=settlement, user=family["admin"])
        assert lucia.amount_owed == Decimal(owed_before)
        owner.patch(
            f"/api/settlements/{settlement.id}/details/{lucia.id}/mark_paid/",
            {"paid": True},
            format="json",
        )

        # Sofía corrige su viaje al primer período: en el segundo hay 1 km más sin registrar
        edit(ids["sofia"], 1040, 1041, owner)

        lucia = SettlementDetail.objects.get(settlement=settlement, user=family["admin"])
        assert lucia.amount_owed == Decimal(owed_after)
        assert lucia.paid is still_paid
        assert lucia.paid_amount == Decimal(owed_before)
        assert_parts_add_up(vehicle)

        edit(ids["sofia"], 1150, 1151, owner)
        lucia = SettlementDetail.objects.get(settlement=settlement, user=family["admin"])
        assert (lucia.amount_owed, lucia.paid, lucia.paid_amount) == (
            Decimal(owed_before),
            True,
            Decimal(owed_before),
        )
        assert stale_settlements(vehicle) == []

    def test_what_has_to_be_returned(self, family, two_periods):
        ids = two_periods["build"]()
        vehicle, owner = two_periods["vehicle"], two_periods["owner"]
        settlement = second_period(vehicle)
        lucia = SettlementDetail.objects.get(settlement=settlement, user=family["admin"])
        assert lucia.amount_owed == Decimal("9950.00")
        owner.patch(
            f"/api/settlements/{settlement.id}/details/{lucia.id}/mark_paid/",
            {"paid": True},
            format="json",
        )

        # Lucía corrige su viaje al primer período: en el segundo solo le
        # queda su parte de los km sin registrar
        edit(ids["lucia_2"], 1040, 1060, owner)

        lucia = SettlementDetail.objects.get(settlement=settlement, user=family["admin"])
        assert lucia.amount_owed == Decimal("4950.00")
        assert lucia.paid is False
        assert lucia.paid_amount == Decimal("9950.00")  # hay que devolverle $5.000
        assert_parts_add_up(vehicle)

        edit(ids["lucia_2"], 1100, 1150, owner)
        lucia = SettlementDetail.objects.get(settlement=settlement, user=family["admin"])
        assert (lucia.amount_owed, lucia.paid, lucia.paid_amount) == (
            Decimal("9950.00"),
            True,
            Decimal("9950.00"),
        )


class TestStillWithinTheConstraint:
    """(d) Las ediciones dejan viajes pegados ([inicio, fin)) y no chocan con
    la restricción de la 0012: una fila por vez, nunca un 409."""

    def test_moves_next_to_other_trips(self, two_periods):
        ids = two_periods["build"]()
        vehicle, owner = two_periods["vehicle"], two_periods["owner"]

        with CaptureQueriesContext(connection) as ctx:
            edit(ids["lucia_2"], 1040, 1060, owner)  # entre 1000-1040 y 1060-1100
            edit(ids["sofia"], 1100, 1101, owner)  # empieza justo en el límite
            edit(ids["sofia"], 1150, 1151, owner)
            edit(ids["lucia_2"], 1100, 1150, owner)

        assert_one_row_at_a_time(ctx.captured_queries)
        assert stale_settlements(vehicle) == []


class TestSameLockAndTransaction:
    def test_a_failure_in_the_period_it_leaves_undoes_the_whole_edit(
        self, two_periods, monkeypatch
    ):
        ids = two_periods["build"]()
        vehicle = two_periods["vehicle"]
        before = snapshot(vehicle)
        left_behind = second_period(vehicle).pk
        original = services.recalculate_settlement

        def fail_on_the_old_period(settlement):
            if settlement.pk == left_behind:
                raise RuntimeError("falla el recálculo")
            return original(settlement)

        monkeypatch.setattr(services, "recalculate_settlement", fail_on_the_old_period)
        client = APIClient(raise_request_exception=True)
        client.force_authenticate(user=two_periods["owner_user"])

        with pytest.raises(RuntimeError):
            client.patch(
                f"/api/trips/{ids['sofia']}/", {"start_km": 1040, "end_km": 1041}, format="json"
            )

        trip = Trip.objects.get(pk=ids["sofia"])
        assert (trip.start_km, trip.end_km) == (1150, 1151)
        assert snapshot(vehicle) == before

    def test_the_vehicle_is_locked_first_and_the_cache_waits_for_the_commit(
        self,
        two_periods,
        monkeypatch,
        django_capture_on_commit_callbacks,
    ):
        ids = two_periods["build"]()
        vehicle = two_periods["vehicle"]
        calls = []
        lock, recalculate = services.lock_vehicles, services.recalculate_settlement
        monkeypatch.setattr(
            services, "lock_vehicles", lambda *v: (calls.append("lock"), lock(*v))[1]
        )
        monkeypatch.setattr(
            services,
            "recalculate_settlement",
            lambda s: (calls.append(s.period_start_km), recalculate(s))[1],
        )
        key = services.dashboard_cache_key(vehicle.pk)
        cache.set(key, "viejo")

        with django_capture_on_commit_callbacks(execute=False) as callbacks:
            edit(ids["sofia"], 1040, 1041, two_periods["owner"])

        assert calls[0] == "lock"
        assert sorted(set(calls[1:])) == [1000, 1100]  # el período que deja y el nuevo
        assert cache.get(key) == "viejo"
        for callback in callbacks:
            callback()
        assert cache.get(key) is None
