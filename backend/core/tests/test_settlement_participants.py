"""M-05: quiénes participan de una liquidación.

Los participantes quedan fijos al crearla: los integrantes activos en ese
momento. Que alguien entre o salga después no cambia los períodos viejos. Quien
maneja en el rango sin haber sido integrante al momento de la carga paga solo
sus km y no entra en el reparto de los km sin registrar (D1 A).

La regla de reparto de los km sin registrar también queda fija: la que tenía el
auto al crear la liquidación (D2 A). Las liquidaciones anteriores a este cambio
no la tienen guardada y siguen usando la del auto.

Los montos de estos tests dividen exacto: los centavos se resuelven en M-08.
"""

from decimal import Decimal

import pytest
from rest_framework.test import APIClient

from core import services
from core.models import FuelLoad, GroupMembership, Settlement, Trip
from core.tests.helpers import assert_parts_sum_total

pytestmark = pytest.mark.django_db


def create_trip(vehicle, user, start_km, end_km, date="2026-07-01"):
    trip = Trip.objects.create(
        vehicle=vehicle,
        user=user,
        trip_date=date,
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


def correct_trip(trip):
    """Alguien corrige un viaje del período (acá solo la fecha) y se recalcula."""
    trip.trip_date = "2026-07-02"
    trip.save()
    services.assign_and_recalculate_trip(trip)


def leave(family, user):
    membership = GroupMembership.objects.get(group=family["group"], user=user)
    membership.is_active = False
    membership.save()


def amounts(settlement):
    return {d.user_id: d.amount_owed for d in settlement.details.all()}


def details(settlement):
    return {d.user_id: d for d in settlement.details.all()}


class TestParticipantsStayFixed:
    def test_member_who_leaves_keeps_their_part(self, family, vehicle):
        """El ejemplo del plan: $10.000 por 100 km, Mariano 50, Sofía 47 y 3 km
        sin registrar entre los tres."""
        owner, admin, member = family["owner"], family["admin"], family["member"]
        trip = create_trip(vehicle, owner, 1000, 1050)
        create_trip(vehicle, member, 1050, 1097)
        settlement = settle(vehicle, owner, 1100, "10000.00")
        before = {
            owner.id: Decimal("5100.00"),
            admin.id: Decimal("100.00"),
            member.id: Decimal("4800.00"),
        }
        assert amounts(settlement) == before

        leave(family, member)
        correct_trip(trip)

        assert amounts(settlement) == before
        assert_parts_sum_total(settlement)

    def test_member_who_joins_later_does_not_absorb_old_km(self, family, vehicle, make_user):
        owner, admin, member = family["owner"], family["admin"], family["member"]
        trip = create_trip(vehicle, owner, 1000, 1050)
        create_trip(vehicle, member, 1050, 1097)
        settlement = settle(vehicle, owner, 1100, "10000.00")

        ana = make_user("Ana", "ana@test.com")
        GroupMembership.objects.create(group=family["group"], user=ana, role="member")
        correct_trip(trip)

        assert amounts(settlement) == {
            owner.id: Decimal("5100.00"),
            admin.id: Decimal("100.00"),
            member.id: Decimal("4800.00"),
        }
        assert_parts_sum_total(settlement)

    def test_new_member_who_registers_an_old_trip_pays_only_their_km(
        self,
        family,
        vehicle,
        make_user,
    ):
        """Ana entra después de la carga y registra un viaje de ese período: paga
        sus 30 km y los 30 km que siguen sin registrar se reparten entre los tres
        que estaban."""
        owner, admin, member = family["owner"], family["admin"], family["member"]
        create_trip(vehicle, owner, 1000, 1040)
        settlement = settle(vehicle, owner, 1100, "10000.00")
        assert amounts(settlement) == {
            owner.id: Decimal("6000.00"),
            admin.id: Decimal("2000.00"),
            member.id: Decimal("2000.00"),
        }

        ana = make_user("Ana", "ana@test.com")
        GroupMembership.objects.create(group=family["group"], user=ana, role="member")
        ana_trip = create_trip(vehicle, ana, 1040, 1070)

        by_user = details(settlement)
        assert amounts(settlement) == {
            owner.id: Decimal("5000.00"),
            admin.id: Decimal("1000.00"),
            member.id: Decimal("1000.00"),
            ana.id: Decimal("3000.00"),
        }
        assert by_user[ana.id].registered_km == 30
        assert by_user[ana.id].unassigned_km_share == Decimal("0.00")
        assert by_user[ana.id].was_active_member is False
        assert by_user[owner.id].was_active_member is True
        assert_parts_sum_total(settlement)

        # si borra el viaje, deja de participar y todo vuelve a como estaba
        services.delete_trip_and_recalculate(ana_trip)
        assert amounts(settlement) == {
            owner.id: Decimal("6000.00"),
            admin.id: Decimal("2000.00"),
            member.id: Decimal("2000.00"),
        }
        assert_parts_sum_total(settlement)

    def test_driver_who_left_does_not_enter_the_drivers_only_split(self, family, vehicle):
        """Con la regla "solo entre quienes manejaron", los km sin registrar
        quedan entre quienes manejaron y tenían parte: Sofía se fue antes de la
        carga, así que paga sus 30 km y nada más."""
        owner, admin, member = family["owner"], family["admin"], family["member"]
        vehicle.split_unassigned_km_all_members = False
        vehicle.save()
        create_trip(vehicle, member, 1000, 1030)
        leave(family, member)
        create_trip(vehicle, owner, 1030, 1080)

        settlement = settle(vehicle, owner, 1100, "10000.00")

        by_user = details(settlement)
        assert amounts(settlement) == {
            owner.id: Decimal("7000.00"),
            admin.id: Decimal("0.00"),
            member.id: Decimal("3000.00"),
        }
        assert by_user[owner.id].unassigned_km_share == Decimal("20.00")
        assert by_user[member.id].unassigned_km_share == Decimal("0.00")
        assert_parts_sum_total(settlement)


class TestSplitRuleIsFrozen:
    def test_new_settlement_keeps_the_rule_it_was_created_with(self, family, vehicle):
        owner, admin, member = family["owner"], family["admin"], family["member"]
        trip = create_trip(vehicle, owner, 1000, 1070)
        settlement = settle(vehicle, owner, 1100, "10000.00")
        assert settlement.split_all_members is True
        before = {
            owner.id: Decimal("8000.00"),
            admin.id: Decimal("1000.00"),
            member.id: Decimal("1000.00"),
        }
        assert amounts(settlement) == before

        vehicle.split_unassigned_km_all_members = False
        vehicle.save()
        correct_trip(trip)

        assert amounts(settlement) == before
        assert_parts_sum_total(settlement)

    def test_drivers_only_rule_is_also_kept(self, family, vehicle):
        owner, admin, member = family["owner"], family["admin"], family["member"]
        vehicle.split_unassigned_km_all_members = False
        vehicle.save()
        trip = create_trip(vehicle, owner, 1000, 1070)
        settlement = settle(vehicle, owner, 1100, "10000.00")
        assert settlement.split_all_members is False

        vehicle.split_unassigned_km_all_members = True
        vehicle.save()
        correct_trip(trip)

        assert amounts(settlement) == {
            owner.id: Decimal("10000.00"),
            admin.id: Decimal("0.00"),
            member.id: Decimal("0.00"),
        }
        assert_parts_sum_total(settlement)

    def test_settlement_without_a_saved_rule_uses_the_vehicles(self, family, vehicle):
        """Las liquidaciones anteriores al deploy no tienen la regla guardada:
        no hay forma de saber cuál regía, así que siguen usando la del auto."""
        owner = family["owner"]
        trip = create_trip(vehicle, owner, 1000, 1070)
        settlement = settle(vehicle, owner, 1100, "10000.00")
        Settlement.objects.filter(id=settlement.id).update(split_all_members=None)

        vehicle.split_unassigned_km_all_members = False
        vehicle.save()
        correct_trip(trip)

        assert amounts(settlement)[owner.id] == Decimal("10000.00")
        assert_parts_sum_total(settlement)


class TestThroughTheApi:
    def test_leaving_the_group_and_editing_a_trip_keeps_the_total(self, family, vehicle):
        """La reproducción de la auditoría, por la API: Sofía manejó la mitad,
        sale del grupo y otro corrige un viaje del período."""
        owner, member = family["owner"], family["member"]
        owner_client = APIClient()
        owner_client.force_authenticate(user=owner)
        member_client = APIClient()
        member_client.force_authenticate(user=member)

        trip = owner_client.post(
            "/api/trips/",
            {
                "vehicle": vehicle.id,
                "trip_date": "2026-07-01",
                "start_km": 1000,
                "end_km": 1050,
            },
            format="json",
        )
        assert trip.status_code == 201, trip.data
        response = member_client.post(
            "/api/trips/",
            {
                "vehicle": vehicle.id,
                "trip_date": "2026-07-02",
                "start_km": 1050,
                "end_km": 1100,
            },
            format="json",
        )
        assert response.status_code == 201, response.data
        response = owner_client.post(
            "/api/fuel-loads/",
            {
                "vehicle": vehicle.id,
                "load_date": "2026-07-10",
                "odometer_km": 1100,
                "amount": "10000.00",
            },
            format="json",
        )
        assert response.status_code == 201, response.data
        settlement = Settlement.objects.get()

        response = member_client.post(f"/api/groups/{family['group'].id}/leave/")
        assert response.status_code == 200, response.data
        response = owner_client.patch(
            f"/api/trips/{trip.data['id']}/",
            {"trip_date": "2026-07-03"},
            format="json",
        )
        assert response.status_code == 200, response.data

        assert amounts(settlement)[member.id] == Decimal("5000.00")
        assert_parts_sum_total(settlement)
