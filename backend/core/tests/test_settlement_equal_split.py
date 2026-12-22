"""Con la regla "solo entre quienes manejaron", si no manejó ningún
integrante, los km sin registrar no los tomaba nadie: con una carga de $50.000
sin viajes, todos quedaban en $0 y el que cargó absorbía todo sin ningún aviso.

Ahora se reparten en partes iguales entre los integrantes, y la
liquidación lo marca para que el front muestre la nota.
"""

from decimal import Decimal

import pytest
from rest_framework.test import APIClient

from core import services
from core.models import FuelLoad, GroupMembership, Trip
from core.tests.helpers import assert_parts_sum_total

pytestmark = pytest.mark.django_db


@pytest.fixture
def drivers_only(vehicle):
    vehicle.split_unassigned_km_all_members = False
    vehicle.save()
    return vehicle


def create_trip(vehicle, user, start_km, end_km):
    trip = Trip.objects.create(
        vehicle=vehicle,
        user=user,
        trip_date="2026-07-01",
        start_km=start_km,
        end_km=end_km,
    )
    services.assign_and_recalculate_trip(trip)
    return trip


def settle(vehicle, user, odometer_km, amount):
    fuel_load = FuelLoad.objects.create(
        vehicle=vehicle,
        loaded_by=user,
        load_date="2026-07-10",
        odometer_km=odometer_km,
        amount=Decimal(amount),
    )
    return services.create_settlement_for_fuel_load(fuel_load)


def amounts(settlement):
    return {d.user_id: d.amount_owed for d in settlement.details.all()}


def equal_split(settlement):
    return services.used_equal_split(settlement, list(settlement.details.all()))


def test_nobody_drove_splits_in_equal_parts(family, drivers_only):
    """Una carga de $50.000 sin viajes: un tercio para cada uno."""
    owner, admin, member = family["owner"], family["admin"], family["member"]

    settlement = settle(drivers_only, owner, 1100, "50000.00")

    assert amounts(settlement) == {
        owner.id: Decimal("16666.67"),
        admin.id: Decimal("16666.67"),
        member.id: Decimal("16666.66"),
    }
    assert equal_split(settlement) is True
    assert_parts_sum_total(settlement)


def test_only_a_former_member_drove(family, drivers_only):
    """Sofía manejó 30 km y se fue antes de la carga: paga sus km, y los 70 sin
    registrar se reparten en partes iguales entre los integrantes."""
    owner, admin, member = family["owner"], family["admin"], family["member"]
    create_trip(drivers_only, member, 1000, 1030)
    membership = GroupMembership.objects.get(group=family["group"], user=member)
    membership.is_active = False
    membership.save()

    settlement = settle(drivers_only, owner, 1100, "10000.00")

    assert amounts(settlement) == {
        owner.id: Decimal("3500.00"),
        admin.id: Decimal("3500.00"),
        member.id: Decimal("3000.00"),
    }
    assert equal_split(settlement) is True
    assert_parts_sum_total(settlement)


def test_when_a_member_drove_the_rule_is_unchanged(family, drivers_only):
    owner, admin, member = family["owner"], family["admin"], family["member"]
    create_trip(drivers_only, admin, 1000, 1030)

    settlement = settle(drivers_only, owner, 1100, "10000.00")

    assert amounts(settlement) == {
        owner.id: Decimal("0.00"),
        admin.id: Decimal("10000.00"),
        member.id: Decimal("0.00"),
    }
    assert equal_split(settlement) is False
    assert_parts_sum_total(settlement)


def test_with_the_all_members_rule_there_is_no_note(family, vehicle):
    """Con "entre todos", las partes iguales son la regla de siempre: no hace
    falta aclarar nada."""
    owner = family["owner"]

    settlement = settle(vehicle, owner, 1100, "30000.00")

    assert set(amounts(settlement).values()) == {Decimal("10000.00")}
    assert equal_split(settlement) is False


def test_the_api_returns_the_mark(family, drivers_only):
    owner = family["owner"]
    settlement = settle(drivers_only, owner, 1100, "50000.00")
    client = APIClient()
    client.force_authenticate(user=owner)

    detail = client.get(f"/api/settlements/{settlement.id}/")
    dashboard = client.get(f"/api/vehicles/{drivers_only.id}/dashboard/")

    assert detail.status_code == 200
    assert detail.data["equal_split"] is True
    assert dashboard.data["settlements"][0]["equal_split"] is True
