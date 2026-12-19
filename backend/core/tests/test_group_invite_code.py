"""W-04: el código de invitación nunca cambiaba y un expulsado podía volver.

Ahora (D8): al sacar a alguien el código cambia; el dueño o un admin puede
generar uno nuevo cuando quiera; quien vuelve a entrar lo hace como
integrante, tuviera el rol que tuviera; y unirse tiene un límite de 10 intentos
por hora por usuario.
"""

import pytest
from django.core.cache import cache
from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from core import services
from core.models import GroupMembership

pytestmark = pytest.mark.django_db

JOIN_LIMIT_MESSAGE = "Demasiados intentos. Probá de nuevo en un rato."


def client_for(user):
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def join(user, code):
    return client_for(user).post("/api/groups/join/", {"invite_code": code}, format="json")


def remove(by, group, user):
    return client_for(by).patch(
        f"/api/groups/{group.id}/members/{user.id}/", {"remove": True}, format="json"
    )


def regenerate(by, group):
    return client_for(by).post(f"/api/groups/{group.id}/invite-code/")


def membership(group, user):
    return GroupMembership.objects.get(group=group, user=user)


class TestRemovingSomeoneChangesTheCode:
    def test_they_cannot_come_back_with_the_old_code(self, family):
        group, sofia = family["group"], family["member"]
        old_code = group.invite_code

        assert remove(family["owner"], group, sofia).status_code == 200

        group.refresh_from_db()
        assert group.invite_code != old_code
        response = join(sofia, old_code)
        assert response.status_code == 400
        assert membership(group, sofia).is_active is False

    def test_with_the_new_code_they_come_back_as_a_member(self, family):
        group, lucia = family["group"], family["admin"]
        remove(family["owner"], group, lucia)
        group.refresh_from_db()

        assert join(lucia, group.invite_code).status_code == 200

        assert (membership(group, lucia).is_active, membership(group, lucia).role) == (
            True,
            "member",
        )

    def test_changing_a_role_keeps_the_code(self, family):
        group = family["group"]
        old_code = group.invite_code

        client_for(family["owner"]).patch(
            f"/api/groups/{group.id}/members/{family['member'].id}/",
            {"role": "admin"},
            format="json",
        )

        group.refresh_from_db()
        assert group.invite_code == old_code


class TestGenerateANewCode:
    @pytest.mark.parametrize("role", ["owner", "admin"])
    def test_the_owner_or_an_admin(self, family, make_user, role):
        group = family["group"]
        old_code = group.invite_code

        response = regenerate(family[role], group)

        assert response.status_code == 200, response.data
        group.refresh_from_db()
        assert response.data["invite_code"] == group.invite_code != old_code
        ana = make_user("Ana", "ana@test.com")
        assert join(ana, old_code).status_code == 400
        assert join(ana, group.invite_code).status_code == 200

    def test_a_member_cannot(self, family):
        group = family["group"]
        old_code = group.invite_code

        response = regenerate(family["member"], group)

        assert response.status_code == 403
        group.refresh_from_db()
        assert group.invite_code == old_code

    def test_someone_outside_the_group_gets_404(self, family, make_user):
        assert regenerate(make_user("Ana", "ana@test.com"), family["group"]).status_code == 404


class TestWhoComesBackIsAMember:
    @pytest.mark.parametrize("role", ["owner", "admin"])
    def test_after_leaving(self, family, role):
        group, user = family["group"], family[role]
        client_for(user).post(f"/api/groups/{group.id}/leave/")
        assert membership(group, user).role == "member"

        assert join(user, group.invite_code).status_code == 200

        assert (membership(group, user).is_active, membership(group, user).role) == (True, "member")
        assert (
            GroupMembership.objects.filter(group=group, role="owner", is_active=True).count() == 1
        )


class TestJoinLimit:
    def test_ten_attempts_per_hour(self, family, make_user):
        ana = make_user("Ana", "ana@test.com")
        for _ in range(10):
            assert join(ana, "NOEXISTE").status_code == 400

        response = join(ana, family["group"].invite_code)

        assert response.status_code == 429
        assert response.data["detail"] == JOIN_LIMIT_MESSAGE
        assert int(response["Retry-After"]) > 0
        assert not GroupMembership.objects.filter(group=family["group"], user=ana).exists()

    def test_the_limit_is_per_user(self, family, make_user):
        ana = make_user("Ana", "ana@test.com")
        for _ in range(11):
            join(ana, "NOEXISTE")

        assert join(family["member"], family["group"].invite_code).status_code == 200


class TestSameRulesAsEveryWrite:
    """Lo que escribe bloquea primero los vehículos del grupo y después la
    fila del grupo, y el cache del dashboard (que incluye el código) se
    invalida después del commit."""

    @pytest.mark.parametrize("operation", ["remove", "regenerate", "join", "leave"])
    def test_the_vehicles_and_then_the_group_are_locked_first(
        self,
        family,
        vehicle,
        make_user,
        operation,
    ):
        group = family["group"]
        ana = make_user("Ana", "ana@test.com")

        with CaptureQueriesContext(connection) as ctx:
            if operation == "remove":
                response = remove(family["owner"], group, family["member"])
            elif operation == "regenerate":
                response = regenerate(family["owner"], group)
            elif operation == "join":
                response = join(ana, group.invite_code)
            else:
                response = client_for(family["member"]).post(f"/api/groups/{group.id}/leave/")
        assert response.status_code == 200, response.data

        sql = [q["sql"] for q in ctx.captured_queries]
        vehicles = next(
            i for i, s in enumerate(sql) if "FOR UPDATE" in s and 'FROM "core_vehicle"' in s
        )
        group_row = next(
            i for i, s in enumerate(sql) if "FOR UPDATE" in s and 'FROM "core_group"' in s
        )
        first_write = next(
            i for i, s in enumerate(sql) if s.startswith(("UPDATE", "INSERT", "DELETE"))
        )
        assert vehicles < group_row < first_write

    def test_a_new_code_refreshes_the_dashboard_after_the_commit(
        self,
        family,
        vehicle,
        django_capture_on_commit_callbacks,
    ):
        key = services.dashboard_cache_key(vehicle.pk)
        cache.set(key, "con el código viejo")

        with django_capture_on_commit_callbacks(execute=False) as callbacks:
            regenerate(family["owner"], family["group"])

        assert cache.get(key) == "con el código viejo"
        for callback in callbacks:
            callback()
        assert cache.get(key) is None
