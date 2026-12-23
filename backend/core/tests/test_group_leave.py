import pytest
from rest_framework.test import APIClient
from rest_framework_simplejwt.tokens import RefreshToken

from core.models import Group, GroupMembership, Vehicle

pytestmark = pytest.mark.django_db


def auth_client(user):
    client = APIClient()
    client.force_authenticate(user=user)
    return client


class TestLeaveGroup:
    def test_member_leaves_group(self, family, vehicle):
        custom = family["member"]
        response = auth_client(custom).post(f"/api/groups/{family['group'].id}/leave/")
        assert response.status_code == 200

        membership = GroupMembership.objects.get(group=family["group"], user=custom)
        assert membership.is_active is False

        # el grupo ya no aparece en la lista del usuario
        groups = auth_client(custom).get("/api/groups/").json()
        assert len(groups) == 0

    def test_ex_member_cannot_see_group_vehicles(self, family, vehicle):
        custom = family["member"]
        client = auth_client(custom)
        client.post(f"/api/groups/{family['group'].id}/leave/")

        vehicles = client.get("/api/vehicles/").json()
        assert len(vehicles) == 0

    def test_rejoin_after_leaving_reactivates_membership(self, family, vehicle):
        custom = family["member"]
        client = auth_client(custom)
        group_id = family["group"].id
        client.post(f"/api/groups/{group_id}/leave/")

        response = auth_client(custom).post(
            "/api/groups/join/", {"invite_code": family["group"].invite_code}
        )
        assert response.status_code == 200

        membership = GroupMembership.objects.get(group=family["group"], user=custom)
        assert membership.is_active is True
        assert membership.removed_at is None

    def test_owner_leaving_transfers_ownership_to_oldest_member(self, family):
        group = family["group"]
        response = auth_client(family["owner"]).post(f"/api/groups/{group.id}/leave/")
        assert response.status_code == 200

        owner_membership = GroupMembership.objects.get(group=group, user=family["owner"])
        admin_membership = GroupMembership.objects.get(group=group, user=family["admin"])
        assert owner_membership.is_active is False
        # el integrante más antiguo después del owner era admin -> ahora es dueño
        assert admin_membership.is_active is True
        assert admin_membership.role == "owner"

        # el grupo sigue vivo para los que quedaron
        assert Group.objects.filter(pk=group.id).exists()

    def test_sole_owner_leaving_deletes_group(self, make_user):
        owner = make_user("Solo", "solo@test.com")
        group = Group.objects.create(name="Grupo Solitario", created_by=owner)
        GroupMembership.objects.create(group=group, user=owner, role="owner")

        response = auth_client(owner).post(f"/api/groups/{group.id}/leave/")
        assert response.status_code == 200
        assert not Group.objects.filter(pk=group.id).exists()

    def test_non_member_cannot_leave(self, family, make_user):
        outsider = make_user("Afuera", "afuera@test.com")
        response = auth_client(outsider).post(f"/api/groups/{family['group'].id}/leave/")
        # el get_queryset filtra por memberships activas -> 404 para no-miembros
        assert response.status_code == 404


def jwt_client(user):
    """Con un access token real, como el front: así se ve que la sesión sigue
    valiendo (nada de 401) aunque el grupo ya no sea del usuario."""
    client = APIClient()
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {RefreshToken.for_user(user).access_token}")
    return client


class TestWhatAnExMemberGets:
    """Lo que el front recibe si vuelve al último grupo o vehículo después de
    salir: 404 en el grupo, el vehículo y su dashboard (no 401, que cerraría la
    sesión, ni 403), y listas vacías."""

    @pytest.fixture(params=["sigue_activo", "borrado", "archivado"])
    def left_group(self, request, make_user):
        ana = make_user("Ana", "ana.sale@test.com")
        group = Group.objects.create(name="Grupo de Ana", created_by=ana)
        GroupMembership.objects.create(group=group, user=ana, role="owner")
        vehicle = Vehicle.objects.create(group=group, name="Auto de Ana", current_km=1000)
        client = jwt_client(ana)
        if request.param == "sigue_activo":
            sofia = make_user("Sofía", "sofia.queda@test.com")
            GroupMembership.objects.create(group=group, user=sofia, role="member")
        if request.param == "archivado":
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

        assert client.post(f"/api/groups/{group.id}/leave/").status_code == 200

        if request.param == "borrado":
            assert not Group.objects.filter(pk=group.id).exists()
        else:
            group.refresh_from_db()
            assert (group.archived_at is not None) == (request.param == "archivado")
        return {"client": client, "group_id": group.id, "vehicle_id": vehicle.id}

    def test_the_group_the_vehicle_and_its_dashboard_are_404(self, left_group):
        client, group_id, vehicle_id = (
            left_group["client"],
            left_group["group_id"],
            left_group["vehicle_id"],
        )

        for url in (
            f"/api/groups/{group_id}/",
            f"/api/vehicles/{vehicle_id}/",
            f"/api/vehicles/{vehicle_id}/dashboard/",
        ):
            assert client.get(url).status_code == 404, url

    def test_the_lists_come_back_empty_and_the_session_is_still_valid(self, left_group):
        client, vehicle_id = left_group["client"], left_group["vehicle_id"]

        for url in ("/api/groups/", "/api/vehicles/", f"/api/trips/?vehicle={vehicle_id}"):
            response = client.get(url)
            assert response.status_code == 200, url
            assert response.json() == [], url
        assert client.get("/api/auth/me/").status_code == 200
