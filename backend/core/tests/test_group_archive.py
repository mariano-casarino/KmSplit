"""M-13: el único integrante que sale de un grupo con historial lo archiva.

Antes el grupo se borraba, y con liquidaciones el borrado chocaba con datos
protegidos: un 409 genérico (antes de M-07, un 500). Ahora el grupo se
archiva: los datos se conservan, no aparece en ningún listado y nadie se
puede unir con su código. Sin historial se sigue borrando.
"""

from decimal import Decimal

import pytest
from django.core.cache import cache
from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from core import services
from core.models import (
    FuelLoad,
    Group,
    GroupMembership,
    Settlement,
    SettlementDetail,
    Trip,
    Vehicle,
)

pytestmark = pytest.mark.django_db


def client_for(user):
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def counts():
    return {
        "grupos": Group.objects.count(),
        "vehiculos": Vehicle.objects.count(),
        "viajes": Trip.objects.count(),
        "cargas": FuelLoad.objects.count(),
        "liquidaciones": Settlement.objects.count(),
        "partes": SettlementDetail.objects.count(),
    }


@pytest.fixture
def lonely_group(make_user):
    """Mariano es el único integrante; el auto tiene un viaje y una carga."""
    mariano = make_user("Mariano", "mariano.solo@test.com")
    group = Group.objects.create(name="Solo Mariano", created_by=mariano)
    membership = GroupMembership.objects.create(group=group, user=mariano, role="owner")
    vehicle = Vehicle.objects.create(group=group, name="Fiesta", current_km=1000)
    client = client_for(mariano)
    assert (
        client.post(
            "/api/trips/",
            {
                "vehicle": vehicle.id,
                "trip_date": "2026-07-01",
                "start_km": 1000,
                "end_km": 1080,
            },
            format="json",
        ).status_code
        == 201
    )
    assert (
        client.post(
            "/api/fuel-loads/",
            {
                "vehicle": vehicle.id,
                "load_date": "2026-07-10",
                "odometer_km": 1100,
                "amount": "10000.00",
                "liters": "20.00",
            },
            format="json",
        ).status_code
        == 201
    )
    return {
        "user": mariano,
        "group": group,
        "membership": membership,
        "vehicle": vehicle,
        "client": client,
    }


class TestTheOnlyMemberLeavesAGroupWithHistory:
    def test_the_group_is_archived_and_nothing_is_deleted(self, lonely_group):
        group = lonely_group["group"]
        before = counts()

        response = lonely_group["client"].post(f"/api/groups/{group.id}/leave/")

        assert response.status_code == 200, response.data
        assert "archivó" in response.data["detail"]
        assert counts() == before
        group.refresh_from_db()
        assert group.archived_at is not None
        lonely_group["membership"].refresh_from_db()
        assert lonely_group["membership"].is_active is False

    def test_it_does_not_appear_anywhere(self, lonely_group):
        group, client = lonely_group["group"], lonely_group["client"]
        client.post(f"/api/groups/{group.id}/leave/")

        assert client.get("/api/groups/").json() == []
        assert client.get(f"/api/groups/{group.id}/").status_code == 404
        assert client.get("/api/vehicles/").json() == []

    def test_nobody_can_join_it(self, lonely_group, family):
        group, client = lonely_group["group"], lonely_group["client"]
        client.post(f"/api/groups/{group.id}/leave/")

        for user in (family["admin"], lonely_group["user"]):
            response = client_for(user).post(
                "/api/groups/join/", {"invite_code": group.invite_code}
            )
            assert response.status_code == 400
            assert response.data["invite_code"] == ["Código de invitación inválido"]
        assert not GroupMembership.objects.filter(group=group, is_active=True).exists()

    def test_also_when_the_only_member_is_not_the_owner(self, lonely_group):
        """Un grupo que quedó sin dueño (por ejemplo, el dueño se bajó el rol)
        se archiva igual cuando sale el último que queda."""
        GroupMembership.objects.filter(pk=lonely_group["membership"].pk).update(role="member")
        group = lonely_group["group"]

        response = lonely_group["client"].post(f"/api/groups/{group.id}/leave/")

        assert response.status_code == 200
        group.refresh_from_db()
        assert group.archived_at is not None

    def test_the_vehicles_are_locked_before_anything_is_written(self, lonely_group):
        group, vehicle = lonely_group["group"], lonely_group["vehicle"]

        with CaptureQueriesContext(connection) as ctx:
            lonely_group["client"].post(f"/api/groups/{group.id}/leave/")

        sql = [q["sql"] for q in ctx.captured_queries]
        lock = next(i for i, s in enumerate(sql) if "FOR UPDATE" in s and '"core_vehicle"' in s)
        first_write = next(
            i for i, s in enumerate(sql) if s.startswith(("UPDATE", "INSERT", "DELETE"))
        )
        assert lock < first_write
        assert str(vehicle.pk) in sql[lock]

    def test_the_dashboard_cache_waits_for_the_commit(
        self, lonely_group, django_capture_on_commit_callbacks
    ):
        group, vehicle = lonely_group["group"], lonely_group["vehicle"]
        key = services.dashboard_cache_key(vehicle.pk)
        cache.set(key, "viejo")

        with django_capture_on_commit_callbacks(execute=False) as callbacks:
            lonely_group["client"].post(f"/api/groups/{group.id}/leave/")

        assert cache.get(key) == "viejo"
        for callback in callbacks:
            callback()
        assert cache.get(key) is None


class TestWithoutHistory:
    def test_the_group_is_still_deleted(self, make_user):
        ana = make_user("Ana", "ana@test.com")
        group = Group.objects.create(name="Grupo nuevo", created_by=ana)
        GroupMembership.objects.create(group=group, user=ana, role="owner")
        Vehicle.objects.create(group=group, name="Sin uso", current_km=0)

        response = client_for(ana).post(f"/api/groups/{group.id}/leave/")

        assert response.status_code == 200
        assert "eliminó" in response.data["detail"]
        assert not Group.objects.filter(pk=group.id).exists()
        assert not Vehicle.objects.filter(group_id=group.id).exists()


def test_with_other_members_nothing_changes(family, vehicle):
    """Si quedan otros, el más antiguo pasa a ser dueño y el grupo sigue."""
    group = family["group"]
    FuelLoad.objects.create(
        vehicle=vehicle,
        loaded_by=family["owner"],
        load_date="2026-07-10",
        odometer_km=1100,
        amount=Decimal("1000.00"),
    )

    response = client_for(family["owner"]).post(f"/api/groups/{group.id}/leave/")

    assert response.status_code == 200
    group.refresh_from_db()
    assert group.archived_at is None
    assert GroupMembership.objects.get(group=group, user=family["admin"]).role == "owner"
