"""Un dispositivo con sesión iniciada, para los tests de sesiones."""

from rest_framework.test import APIClient

OLD_PASSWORD = "testpass123"
NEW_PASSWORD = "NewPass99!x"
COOKIE = "kmsplit_refresh"
WEEK = 7 * 24 * 60 * 60


class Device:
    """Un navegador con su sesión: el access y el refresh que vinieron en el body,
    y la cookie en el client."""

    def __init__(self, response, client):
        assert response.status_code == 200, response.data
        self.client = client
        self.access = response.data["access"]
        self.refresh = response.data.get("refresh")

    @classmethod
    def login(cls, user, remember=True):
        client = APIClient()
        response = client.post(
            "/api/auth/login/",
            {"email": user.email, "password": OLD_PASSWORD, "remember": remember},
            format="json",
        )
        return cls(response, client)

    def me(self, access=None):
        """Un pedido común, autenticado con el access."""
        return APIClient().get(
            "/api/auth/me/", HTTP_AUTHORIZATION=f"Bearer {access or self.access}"
        )

    @property
    def cookie(self):
        return self.client.cookies[COOKIE].value

    def renew_with_cookie(self):
        return self.client.post("/api/auth/refresh/")

    def renew_with_body(self, refresh=None):
        """Como la app instalada en iPhone, donde la cookie puede faltar."""
        return APIClient().post("/api/auth/refresh/", {"refresh": refresh or self.refresh})

    def change_password(self, current=OLD_PASSWORD, **extra):
        return self.client.post(
            "/api/auth/change-password/",
            {
                "current_password": current,
                "new_password": NEW_PASSWORD,
                "confirm_password": NEW_PASSWORD,
                **extra,
            },
            format="json",
            HTTP_AUTHORIZATION=f"Bearer {self.access}",
        )
