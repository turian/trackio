import httpx2
import huggingface_hub as hf
import pytest
from starlette.testclient import TestClient

from trackio import server
from trackio.sqlite_storage import SQLiteStorage

OWNER_COOKIE = {"Cookie": "trackio_hf_access_token=owner-oauth"}


class _Scheduler:
    def trigger(self):
        class _Done:
            def result(self):
                return None

        return _Done()


@pytest.fixture
def space_client(monkeypatch, temp_dir):
    monkeypatch.setenv("SYSTEM", "spaces")
    monkeypatch.setenv("SPACE_AUTHOR_NAME", "owner")
    monkeypatch.setenv("SPACE_REPO_NAME", "demo")
    monkeypatch.delenv("TRACKIO_BUCKET_ID", raising=False)
    monkeypatch.delenv("TRACKIO_DATASET_ID", raising=False)
    monkeypatch.delenv("HF_TOKEN", raising=False)
    monkeypatch.setattr(
        server.HfApi, "whoami", lambda *a, **k: {"name": "owner", "orgs": []}
    )
    monkeypatch.setattr(server, "_oauth_write_cache", {})
    monkeypatch.setattr(server, "import_inbox_once", lambda: 0)
    monkeypatch.setattr(server, "start_inbox_poller", lambda: None)
    syncs = []
    monkeypatch.setattr(
        SQLiteStorage, "export_to_parquet", staticmethod(lambda: syncs.append(1))
    )
    monkeypatch.setattr(
        SQLiteStorage, "get_scheduler", staticmethod(lambda: _Scheduler())
    )
    app, _ = server.build_starlette_app_only()
    client = TestClient(app)
    client.syncs = syncs
    return client


@pytest.mark.parametrize(
    "content_type",
    ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data", None],
)
@pytest.mark.parametrize("route", ["/api/delete_run", "/gradio_api/call/delete_run"])
def test_cookie_write_without_json_content_type_is_rejected(
    space_client, content_type, route
):
    SQLiteStorage.bulk_log("proj", "victim", [{"loss": 1.0}], steps=[0])
    headers = dict(OWNER_COOKIE)
    if content_type is not None:
        headers["Content-Type"] = content_type

    response = space_client.post(
        route,
        content='{"project": "proj", "run": "victim"}',
        headers=headers,
    )

    assert response.status_code == 415
    assert SQLiteStorage.get_runs("proj") == ["victim"]


def test_cookie_write_with_json_content_type_still_works(space_client):
    SQLiteStorage.bulk_log("proj", "old", [{"loss": 1.0}], steps=[0])

    renamed = space_client.post(
        "/api/rename_run",
        json={"project": "proj", "old_name": "old", "new_name": "new"},
        headers={**OWNER_COOKIE, "Content-Type": "application/json; charset=utf-8"},
    )
    assert renamed.status_code == 200
    assert SQLiteStorage.get_runs("proj") == ["new"]

    deleted = space_client.post(
        "/api/delete_run",
        json={"project": "proj", "run": "new"},
        headers=OWNER_COOKIE,
    )
    assert deleted.status_code == 200
    assert SQLiteStorage.get_runs("proj") == []


def test_reads_and_cookieless_writes_do_not_need_json_content_type(
    space_client, monkeypatch
):
    SQLiteStorage.bulk_log("proj", "run", [{"loss": 1.0}], steps=[0])
    monkeypatch.setattr(server, "check_hf_token_has_write_access", lambda token: None)

    read = space_client.post(
        "/api/get_runs_for_project",
        content='{"project": "proj"}',
        headers={**OWNER_COOKIE, "Content-Type": "text/plain"},
    )
    assert read.status_code == 200

    synced = space_client.post(
        "/api/force_sync", headers={"Authorization": "Bearer hf_write"}
    )
    assert synced.status_code == 200


def test_force_sync_requires_write_access_on_spaces(space_client, monkeypatch):
    anonymous = space_client.post("/api/force_sync", json={})
    assert anonymous.status_code == 400
    assert "Write access" in anonymous.json()["error"]
    assert space_client.syncs == []

    def deny(token):
        raise PermissionError("no write access")

    monkeypatch.setattr(server, "check_hf_token_has_write_access", deny)
    denied = space_client.post(
        "/api/force_sync", json={}, headers={"Authorization": "Bearer hf_read"}
    )
    assert denied.status_code == 400
    assert space_client.syncs == []


def test_force_sync_allowed_for_writers_on_spaces(space_client, monkeypatch):
    seen = []
    monkeypatch.setattr(server, "check_hf_token_has_write_access", seen.append)

    bearer = space_client.post(
        "/api/force_sync", json={}, headers={"Authorization": "Bearer hf_write"}
    )
    assert bearer.status_code == 200
    assert seen == ["hf_write"]

    oauth = space_client.post("/api/force_sync", json={}, headers=OWNER_COOKIE)
    assert oauth.status_code == 200
    assert len(space_client.syncs) == 2


def test_force_sync_requires_write_token_locally(space_client, monkeypatch):
    monkeypatch.delenv("SYSTEM")

    anonymous = space_client.post("/api/force_sync", json={})
    assert anonymous.status_code == 400
    assert space_client.syncs == []

    authorized = space_client.post(
        "/api/force_sync",
        json={},
        headers={"X-Trackio-Write-Token": server.write_token},
    )
    assert authorized.status_code == 200
    assert space_client.syncs == [1]


def test_force_sync_does_not_skip_the_dataset_import(space_client, monkeypatch):
    monkeypatch.setattr(server, "check_hf_token_has_write_access", lambda token: None)
    monkeypatch.setattr(SQLiteStorage, "_dataset_import_attempted", False)
    loads = []
    monkeypatch.setattr(
        SQLiteStorage, "load_from_dataset", staticmethod(lambda: loads.append(1))
    )

    response = space_client.post(
        "/api/force_sync", json={}, headers={"Authorization": "Bearer hf_write"}
    )

    assert response.status_code == 200
    assert loads == [1]
    assert SQLiteStorage._dataset_import_attempted is False


def test_run_mutations_allowed_with_bearer_token_on_spaces(space_client, monkeypatch):
    SQLiteStorage.bulk_log("proj", "old", [{"loss": 1.0}], steps=[0])
    seen = []
    monkeypatch.setattr(server, "check_hf_token_has_write_access", seen.append)
    headers = {"Authorization": "Bearer hf_write"}

    status = space_client.post("/api/get_run_mutation_status", json={}, headers=headers)
    assert status.status_code == 200
    assert status.json()["data"] == {
        "spaces": True,
        "allowed": True,
        "auth": "bearer",
    }
    assert seen == ["hf_write"]

    renamed = space_client.post(
        "/api/rename_run",
        json={"project": "proj", "old_name": "old", "new_name": "new"},
        headers=headers,
    )
    assert renamed.status_code == 200
    assert SQLiteStorage.get_runs("proj") == ["new"]
    assert seen == ["hf_write", "hf_write"]

    deleted = space_client.post(
        "/api/delete_run",
        json={"project": "proj", "run": "new"},
        headers=headers,
    )
    assert deleted.status_code == 200
    assert deleted.json()["data"] is True
    assert SQLiteStorage.get_runs("proj") == []
    assert seen == ["hf_write", "hf_write", "hf_write"]


def test_run_mutations_reject_insufficient_bearer_token_on_spaces(
    space_client, monkeypatch
):
    SQLiteStorage.bulk_log("proj", "victim", [{"loss": 1.0}], steps=[0])

    def deny(token):
        raise PermissionError("no write access")

    monkeypatch.setattr(server, "check_hf_token_has_write_access", deny)
    headers = {"Authorization": "Bearer hf_read"}

    status = space_client.post("/api/get_run_mutation_status", json={}, headers=headers)
    assert status.status_code == 200
    assert status.json()["data"] == {
        "spaces": True,
        "allowed": False,
        "auth": "bearer_insufficient",
    }

    renamed = space_client.post(
        "/api/rename_run",
        json={"project": "proj", "old_name": "victim", "new_name": "stolen"},
        headers=headers,
    )
    assert renamed.status_code == 400
    assert "no write access" in renamed.json()["error"]

    deleted = space_client.post(
        "/api/delete_run",
        json={"project": "proj", "run": "victim"},
        headers=headers,
    )
    assert deleted.status_code == 400
    assert "no write access" in deleted.json()["error"]
    assert SQLiteStorage.get_runs("proj") == ["victim"]


def test_insufficient_bearer_falls_back_to_oauth_and_write_token_on_spaces(
    space_client, monkeypatch
):
    SQLiteStorage.bulk_log("proj", "old", [{"loss": 1.0}], steps=[0])

    def deny_bearer(token):
        raise PermissionError("read-only bearer")

    oauth_seen = []
    monkeypatch.setattr(server, "check_hf_token_has_write_access", deny_bearer)
    monkeypatch.setattr(server, "check_oauth_token_has_write_access", oauth_seen.append)

    cookie_headers = {
        "Authorization": "Bearer hf_read",
        "Cookie": "trackio_hf_access_token=oauth_owner",
    }
    status = space_client.post(
        "/api/get_run_mutation_status", json={}, headers=cookie_headers
    )
    assert status.status_code == 200
    assert status.json()["data"] == {
        "spaces": True,
        "allowed": True,
        "auth": "oauth",
    }
    assert oauth_seen == ["oauth_owner"]

    renamed = space_client.post(
        "/api/rename_run",
        json={"project": "proj", "old_name": "old", "new_name": "mid"},
        headers=cookie_headers,
    )
    assert renamed.status_code == 200
    assert SQLiteStorage.get_runs("proj") == ["mid"]

    write_token_headers = {
        "Authorization": "Bearer hf_read",
        "X-Trackio-Write-Token": server.write_token,
    }
    wt_status = space_client.post(
        "/api/get_run_mutation_status", json={}, headers=write_token_headers
    )
    assert wt_status.status_code == 200
    assert wt_status.json()["data"] == {
        "spaces": True,
        "allowed": True,
        "auth": "write_token",
    }

    deleted = space_client.post(
        "/api/delete_run",
        json={"project": "proj", "run": "mid"},
        headers=write_token_headers,
    )
    assert deleted.status_code == 200
    assert SQLiteStorage.get_runs("proj") == []


def test_valid_bearer_precedes_failing_oauth_cookie_on_spaces(
    space_client, monkeypatch
):
    SQLiteStorage.bulk_log("proj", "run1", [{"loss": 1.0}], steps=[0])
    oauth_called = []

    def fail_oauth(token):
        oauth_called.append(token)
        raise PermissionError("oauth denied")

    monkeypatch.setattr(server, "check_hf_token_has_write_access", lambda token: None)
    monkeypatch.setattr(server, "check_oauth_token_has_write_access", fail_oauth)

    headers = {
        "Authorization": "Bearer hf_write",
        "Cookie": "trackio_hf_access_token=oauth_read",
    }
    status = space_client.post("/api/get_run_mutation_status", json={}, headers=headers)
    assert status.status_code == 200
    assert status.json()["data"] == {
        "spaces": True,
        "allowed": True,
        "auth": "bearer",
    }
    assert oauth_called == []

    deleted = space_client.post(
        "/api/delete_run",
        json={"project": "proj", "run": "run1"},
        headers=headers,
    )
    assert deleted.status_code == 200
    assert oauth_called == []


@pytest.mark.parametrize(
    "auth_header",
    ["", "Basic dXNlcjpwYXNz", "Bearer", "Bearer   ", "Bearer a b"],
)
def test_malformed_authorization_header_falls_through_on_spaces(
    space_client, monkeypatch, auth_header
):
    bearer_called = []
    monkeypatch.setattr(server, "check_hf_token_has_write_access", bearer_called.append)
    monkeypatch.setattr(
        server, "check_oauth_token_has_write_access", lambda token: None
    )

    anon = space_client.post(
        "/api/get_run_mutation_status",
        json={},
        headers={"Authorization": auth_header},
    )
    assert anon.status_code == 200
    assert anon.json()["data"] == {"spaces": True, "allowed": False, "auth": "none"}

    with_cookie = space_client.post(
        "/api/get_run_mutation_status",
        json={},
        headers={
            "Authorization": auth_header,
            "Cookie": "trackio_hf_access_token=oauth_owner",
        },
    )
    assert with_cookie.status_code == 200
    assert with_cookie.json()["data"] == {
        "spaces": True,
        "allowed": True,
        "auth": "oauth",
    }
    assert bearer_called == []


def test_run_mutations_ignore_bearer_token_locally(space_client, monkeypatch):
    monkeypatch.delenv("SYSTEM")
    SQLiteStorage.bulk_log("proj", "local_run", [{"loss": 1.0}], steps=[0])
    bearer_called = []
    monkeypatch.setattr(server, "check_hf_token_has_write_access", bearer_called.append)

    headers = {"Authorization": "Bearer hf_write"}
    status = space_client.post("/api/get_run_mutation_status", json={}, headers=headers)
    assert status.status_code == 200
    assert status.json()["data"] == {"spaces": False, "allowed": False, "auth": "none"}

    deleted = space_client.post(
        "/api/delete_run",
        json={"project": "proj", "run": "local_run"},
        headers=headers,
    )
    assert deleted.status_code == 400
    assert SQLiteStorage.get_runs("proj") == ["local_run"]
    assert bearer_called == []


def test_bearer_with_cookie_keeps_csrf_content_type_guard(space_client, monkeypatch):
    monkeypatch.setattr(server, "check_hf_token_has_write_access", lambda token: None)
    response = space_client.post(
        "/api/delete_run",
        content='{"project":"proj","run":"r"}',
        headers={
            "Authorization": "Bearer hf_write",
            "Cookie": "trackio_hf_access_token=oauth_owner",
            "Content-Type": "text/plain",
        },
    )
    assert response.status_code == 415


def test_anonymous_run_mutation_error_mentions_bearer_header(space_client):
    response = space_client.post(
        "/api/rename_run",
        json={"project": "proj", "old_name": "a", "new_name": "b"},
    )
    assert response.status_code == 400
    assert "Authorization: Bearer" in response.json()["error"]


def _raise_hub_status(status_code):
    def whoami(*args, **kwargs):
        request = httpx2.Request("GET", "https://huggingface.co/api/whoami-v2")
        response = httpx2.Response(status_code, request=request)
        raise hf.errors.HfHubHTTPError("Hub error", response=response)

    return whoami


def test_expired_oauth_cookie_is_rejected_without_server_error(
    space_client, monkeypatch
):
    SQLiteStorage.bulk_log("proj", "victim", [{"loss": 1.0}], steps=[0])
    monkeypatch.setattr(server.HfApi, "whoami", _raise_hub_status(401))
    headers = {"Cookie": "trackio_hf_access_token=expired"}

    status = space_client.post("/api/get_run_mutation_status", json={}, headers=headers)
    assert status.status_code == 200
    assert status.json()["data"] == {
        "spaces": True,
        "allowed": False,
        "auth": "oauth_insufficient",
    }

    deleted = space_client.post(
        "/api/delete_run", json={"project": "proj", "run": "victim"}, headers=headers
    )
    assert deleted.status_code == 400
    assert "Sign in with Hugging Face again" in deleted.json()["error"]
    assert SQLiteStorage.get_runs("proj") == ["victim"]

    with_write_token = space_client.post(
        "/api/delete_run",
        json={"project": "proj", "run": "victim"},
        headers={**headers, "X-Trackio-Write-Token": server.write_token},
    )
    assert with_write_token.status_code == 200
    assert SQLiteStorage.get_runs("proj") == []


def test_hub_outage_during_oauth_check_does_not_allow_delete(space_client, monkeypatch):
    SQLiteStorage.bulk_log("proj", "victim", [{"loss": 1.0}], steps=[0])
    monkeypatch.setattr(server.HfApi, "whoami", _raise_hub_status(503))

    deleted = space_client.post(
        "/api/delete_run",
        json={"project": "proj", "run": "victim"},
        headers={"Cookie": "trackio_hf_access_token=owner"},
    )
    assert deleted.status_code == 500
    assert SQLiteStorage.get_runs("proj") == ["victim"]
