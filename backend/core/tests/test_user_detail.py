"""M-02: GET /api/auth/users/{id}/ solo muestra usuarios con los que se comparte
grupo. El frontend lo usa para el perfil de un integrante (configuración) y
para el nombre del autor al editar un viaje ajeno, que puede ser un ex
integrante: por eso alcanza con cualquier membresía (activa o no) del otro en
un grupo donde quien pregunta está activo."""

import pytest
from rest_framework.test import APIClient

from core.models import Group, GroupMembership

pytestmark = pytest.mark.django_db


def auth_client(user):
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def user_url(user_id):
    return f"/api/auth/users/{user_id}/"


@pytest.fixture
def outsider(make_user):
    """Usuario de otro grupo, sin nada en común con la familia."""
    user = make_user("Externo", "externo@test.com")
    group = Group.objects.create(name="Grupo ajeno", created_by=user)
    GroupMembership.objects.create(group=group, user=user, role="owner")
    return user


class TestSinGrupoEnComun:
    def test_usuario_de_otro_grupo_recibe_404(self, family, outsider):
        response = auth_client(outsider).get(user_url(family["member"].id))

        assert response.status_code == 404
        assert "sofia@test.com" not in str(response.data)

    def test_ajeno_responde_igual_que_inexistente(self, family, outsider):
        client = auth_client(outsider)
        ajeno = client.get(user_url(family["member"].id))
        inexistente = client.get(user_url(999_999))

        assert ajeno.status_code == inexistente.status_code == 404
        assert ajeno.data == inexistente.data

    def test_usuario_sin_grupos_no_ve_a_nadie(self, family, make_user):
        solo = make_user("Solo", "solo@test.com")

        response = auth_client(solo).get(user_url(family["owner"].id))

        assert response.status_code == 404

    def test_ex_integrante_no_ve_a_su_ex_grupo(self, family):
        GroupMembership.objects.filter(group=family["group"], user=family["member"]).update(
            is_active=False
        )

        response = auth_client(family["member"]).get(user_url(family["owner"].id))

        assert response.status_code == 404


class TestConGrupoEnComun:
    def test_integrante_ve_a_otro_integrante(self, family):
        response = auth_client(family["member"]).get(user_url(family["owner"].id))

        assert response.status_code == 200
        assert response.data["name"] == "Mariano"
        assert response.data["email"] == "mariano@test.com"

    def test_integrante_activo_ve_a_un_ex_integrante(self, family):
        """El autor de un viaje viejo puede haberse ido del grupo."""
        GroupMembership.objects.filter(group=family["group"], user=family["member"]).update(
            is_active=False
        )

        response = auth_client(family["owner"]).get(user_url(family["member"].id))

        assert response.status_code == 200
        assert response.data["name"] == "Sofía"

    def test_cada_uno_se_ve_a_si_mismo(self, make_user):
        solo = make_user("Solo", "solo@test.com")

        response = auth_client(solo).get(user_url(solo.id))

        assert response.status_code == 200
        assert response.data["email"] == "solo@test.com"
