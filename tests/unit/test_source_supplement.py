"""Stable source-supplement assembly tests; no network calls are made."""

import hashlib
import importlib.util
import io
import json
import tarfile
import tomllib
import urllib.request
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "build_source_supplement.py"
REPO_ROOT = SCRIPT.parents[1]
SPEC = importlib.util.spec_from_file_location("source_supplement_tests", SCRIPT)
supplement = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(supplement)


class Response(io.BytesIO):
    status = 200

    def __init__(self, content, url, *, content_length=True):
        super().__init__(content)
        self._url = url
        self.headers = {"Content-Length": str(len(content))} if content_length else {}

    def geturl(self):
        return self._url

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        self.close()


class Opener:
    def __init__(self, payloads):
        self.payloads = payloads
        self.requests = []

    def open(self, request, *, timeout):
        assert timeout == 30
        assert request.header_items() == []
        self.requests.append(request)
        return Response(self.payloads[request.full_url], request.full_url)


def digest(data):
    return hashlib.sha256(data).hexdigest()


@pytest.fixture
def candidate(tmp_path):
    notices = tmp_path / "notices"
    notices.mkdir()
    historical = b'{"historical":"verified"}\n'
    notice = b"fixture notice\n"
    (notices / "beta-source-manifest.json").write_bytes(historical)
    (notices / "NOTICE.txt").write_bytes(notice)

    payloads = {
        "https://sources.example/orjson.tar.gz": b"orjson-source",
        "https://sources.example/pglast.tar.gz": b"pglast-source",
        "https://sources.example/psycopg.tar.gz": b"psycopg-source",
        "https://sources.example/psycopg-binary.tar.gz": b"psycopg-binary-source",
    }
    lock = "".join(
        f"{name}=={version} \\\n+    --hash=sha256:{'a' * 64}\n"
        for name, version in (
            ("orjson", "3.12.0"),
            ("pglast", "7.18"),
            ("psycopg", "3.3.5"),
            ("psycopg-binary", "3.3.5"),
        )
    ).encode()
    lock_path = tmp_path / "requirements.lock"
    lock_path.write_bytes(lock)

    sources = []
    mappings = {}
    for name, version, filename, url in (
        ("orjson", "3.12.0", "orjson.tar.gz", "https://sources.example/orjson.tar.gz"),
        ("pglast", "7.18", "pglast.tar.gz", "https://sources.example/pglast.tar.gz"),
        ("psycopg", "3.3.5", "psycopg.tar.gz", "https://sources.example/psycopg.tar.gz"),
        (
            "psycopg-binary",
            "3.3.5",
            "psycopg-binary.tar.gz",
            "https://sources.example/psycopg-binary.tar.gz",
        ),
    ):
        data = payloads[url]
        sources.append(
            {
                "file": filename,
                "source": url,
                "sha256": digest(data),
                "size": len(data),
            }
        )
        mappings[name] = {
            "version": version,
            "files": [filename],
            "rationale": "fixture explicit mapping",
        }
    manifest = {
        "schema_version": 2,
        "release_version": "1.0.0",
        "recorded_on": "2026-09-22",
        "scope": "test stable dependency source set",
        "dependency_lock": {
            "file": "requirements.lock",
            "sha256": digest(lock),
            "package_count": 4,
        },
        "historical_source_manifest": {
            "file": "beta-source-manifest.json",
            "sha256": digest(historical),
            "relationship": "fixture historical identity",
        },
        "package_source_mappings": mappings,
        "sources": sources,
        "notices": [{"file": "NOTICE.txt", "size": len(notice), "sha256": digest(notice)}],
    }
    manifest_path = tmp_path / supplement.MANIFEST_NAME
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n")
    return tmp_path, manifest_path, lock_path, notices, manifest, payloads


def build(candidate, directory, *, opener=None):
    _, manifest, lock, notices, _, payloads = candidate
    directory.mkdir()
    output = directory / supplement.ARCHIVE_NAME
    supplement.build(
        manifest,
        output,
        requirements_lock=lock,
        notices_directory=notices,
        opener=opener or Opener(payloads),
    )
    return output


def test_build_is_deterministic_complete_and_header_free(candidate, tmp_path):
    opener = Opener(candidate[-1])
    first = build(candidate, tmp_path / "first", opener=opener)
    second = build(candidate, tmp_path / "second")
    assert first.read_bytes() == second.read_bytes()
    assert len(opener.requests) == 4

    with tarfile.open(first, "r:gz") as archive:
        members = archive.getmembers()
        assert all(member.isfile() for member in members)
        assert all(member.mtime == 0 and member.uid == 0 and member.gid == 0 for member in members)
        prefix = supplement.ARCHIVE_ROOT + "/"
        payload = {
            member.name.removeprefix(prefix): archive.extractfile(member).read()
            for member in members
        }
    assert supplement.MANIFEST_NAME in payload
    assert "notices/NOTICE.txt" in payload
    assert {name for name in payload if name.startswith("sources/")} == {
        "sources/orjson.tar.gz",
        "sources/pglast.tar.gz",
        "sources/psycopg.tar.gz",
        "sources/psycopg-binary.tar.gz",
    }
    expected_sums = "".join(
        f"{digest(data)}  {name}\n"
        for name, data in sorted(payload.items())
        if name != "SHA256SUMS"
    ).encode()
    assert payload["SHA256SUMS"] == expected_sums


def test_build_supports_a_future_stable_version(candidate, tmp_path):
    version = "1.2.3"
    manifest = candidate[4]
    manifest["release_version"] = version
    manifest_path = candidate[0] / f"source-manifest-{version}.json"
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    output_dir = tmp_path / "future"
    output_dir.mkdir()
    output = output_dir / f"opsgraph-{version}-third-party-sources.tar.gz"

    supplement.build(
        manifest_path,
        output,
        requirements_lock=candidate[2],
        notices_directory=candidate[3],
        opener=Opener(candidate[-1]),
        release_version=version,
    )

    with tarfile.open(output, "r:gz") as archive:
        names = {member.name for member in archive.getmembers()}
    assert f"opsgraph-{version}-third-party-sources/source-manifest-{version}.json" in names


@pytest.mark.parametrize(
    "url",
    [
        "http://sources.example/source.tar.gz",
        "file:///tmp/source.tar.gz",
        "https://user:secret@sources.example/source.tar.gz",
        "https://sources.example/source.tar.gz#fragment",
    ],
)
def test_manifest_rejects_non_https_credentials_and_fragments(candidate, tmp_path, url):
    *_, manifest, _ = candidate
    manifest["sources"][0]["source"] = url
    candidate[1].write_text(json.dumps(manifest))
    with pytest.raises(supplement.SupplementError, match="credential-free HTTPS"):
        build(candidate, tmp_path / "bad-url")


def test_redirects_forbid_scheme_changes_and_drop_all_headers():
    handler = supplement._SafeRedirect()
    request = urllib.request.Request(
        "https://sources.example/original", headers={"Authorization": "secret"}
    )
    redirected = handler.redirect_request(
        request, None, 302, "moved", {}, "https://cdn.example/archive"
    )
    assert redirected.full_url == "https://cdn.example/archive"
    assert redirected.header_items() == []
    with pytest.raises(supplement.SupplementError, match="credential-free HTTPS"):
        handler.redirect_request(request, None, 302, "moved", {}, "http://cdn.example/archive")


def test_download_rejects_wrong_size_or_digest_without_output(candidate, tmp_path):
    payloads = dict(candidate[-1])
    first_url = candidate[4]["sources"][0]["source"]
    payloads[first_url] += b"unexpected"
    output_dir = tmp_path / "wrong-download"
    with pytest.raises(supplement.SupplementError, match="size"):
        build(candidate, output_dir, opener=Opener(payloads))
    assert not (output_dir / supplement.ARCHIVE_NAME).exists()

    payloads = dict(candidate[-1])
    payloads[first_url] = payloads[first_url][::-1]
    digest_dir = tmp_path / "wrong-digest"
    with pytest.raises(supplement.SupplementError, match="identity"):
        build(candidate, digest_dir, opener=Opener(payloads))
    assert not (digest_dir / supplement.ARCHIVE_NAME).exists()


def test_manifest_requires_complete_locked_and_explicit_source_coverage(candidate, tmp_path):
    manifest = candidate[4]
    del manifest["package_source_mappings"]["pglast"]
    candidate[1].write_text(json.dumps(manifest))
    with pytest.raises(supplement.SupplementError, match="explicit package-source"):
        build(candidate, tmp_path / "missing-mapping")


def test_schema_three_archives_shared_sources_once(candidate, tmp_path):
    _, manifest_path, lock, notices, manifest, payloads = candidate
    manifest["schema_version"] = 3
    manifest["vendored_sources"] = []
    manifest["package_source_mappings"]["psycopg-binary"]["files"].append("psycopg.tar.gz")
    manifest_path.write_text(json.dumps(manifest))
    opener = Opener(payloads)
    output = build(candidate, tmp_path / "shared", opener=opener)

    assert len(opener.requests) == 4
    with tarfile.open(output) as archive:
        assert archive.getnames().count(f"{supplement.ARCHIVE_ROOT}/sources/psycopg.tar.gz") == 1

    manifest["schema_version"] = 2
    del manifest["vendored_sources"]
    with pytest.raises(supplement.SupplementError, match="source is mapped more than once"):
        supplement._validate_manifest(manifest, lock, notices)


def test_schema_three_rejects_duplicate_citation_even_when_sharing_is_supported(candidate):
    _, _, lock, notices, manifest, _ = candidate
    manifest["schema_version"] = 3
    manifest["vendored_sources"] = []
    manifest["package_source_mappings"]["pglast"]["files"].append("PGLAST.tar.gz")

    with pytest.raises(supplement.SupplementError, match="cites a source more than once"):
        supplement._validate_manifest(manifest, lock, notices)


def test_schema_three_cannot_use_a_vendored_source_as_a_package_source(candidate):
    _, _, lock, notices, manifest, _ = candidate
    manifest["schema_version"] = 3
    source = manifest["sources"].pop()
    manifest["vendored_sources"] = [{**source, "purpose": "not a Python package source"}]

    with pytest.raises(supplement.SupplementError, match="must cite an unnamed package source"):
        supplement._validate_manifest(manifest, lock, notices)


def test_manifest_rejects_duplicate_names_and_global_bound(candidate, tmp_path, monkeypatch):
    manifest = candidate[4]
    duplicate = dict(manifest["sources"][0])
    duplicate["file"] = manifest["sources"][0]["file"].upper()
    manifest["sources"].append(duplicate)
    candidate[1].write_text(json.dumps(manifest))
    with pytest.raises(supplement.SupplementError, match="duplicate source"):
        build(candidate, tmp_path / "duplicate")

    manifest["sources"].pop()
    candidate[1].write_text(json.dumps(manifest))
    monkeypatch.setattr(supplement, "MAX_TOTAL_SOURCE_BYTES", 1)
    with pytest.raises(supplement.SupplementError, match="global size"):
        build(candidate, tmp_path / "too-large")


@pytest.mark.parametrize("filename", ["../escape.tar.gz", "CON", "trailing."])
def test_manifest_rejects_unsafe_cross_platform_names(candidate, tmp_path, filename):
    manifest = candidate[4]
    manifest["sources"][0]["file"] = filename
    manifest["package_source_mappings"]["orjson"]["files"] = [filename]
    candidate[1].write_text(json.dumps(manifest))
    with pytest.raises(supplement.SupplementError, match="unsafe|reserved"):
        build(candidate, tmp_path / "unsafe-name")


def test_checked_in_history_and_notices_are_identity_checked(candidate, tmp_path):
    candidate[3].joinpath("beta-source-manifest.json").write_text("changed")
    with pytest.raises(supplement.SupplementError, match="historical.*identity"):
        build(candidate, tmp_path / "changed-history")

    candidate[3].joinpath("beta-source-manifest.json").write_bytes(b'{"historical":"verified"}\n')
    candidate[3].joinpath("NOTICE.txt").write_text("changed")
    with pytest.raises(supplement.SupplementError, match="notice identity"):
        build(candidate, tmp_path / "changed-notice")


def test_reserved_or_existing_output_is_rejected(candidate, tmp_path):
    output_dir = tmp_path / "existing"
    output_dir.mkdir()
    output = output_dir / supplement.ARCHIVE_NAME
    output.write_text("do not replace")
    with pytest.raises(supplement.SupplementError, match="already exists"):
        supplement.build(
            candidate[1],
            output,
            requirements_lock=candidate[2],
            notices_directory=candidate[3],
            opener=Opener(candidate[-1]),
        )
    assert output.read_text() == "do not replace"


def test_historical_manifest_preserves_verified_source_identities():
    notices = REPO_ROOT / "docs" / "release" / "notices"
    manifest, _ = supplement._load_manifest(notices / supplement.MANIFEST_NAME)
    sources = manifest["sources"]
    historical = json.loads((notices / "beta-source-manifest.json").read_bytes())

    for current, previous in zip(sources[:74], historical["sources"], strict=True):
        if current.get("name") == "urllib3":
            assert previous["version"] == "2.7.0"
            assert current["version"] == "2.8.0"
            assert current["file"] == "urllib3-2.8.0.tar.gz"
        else:
            assert current == previous
    assert {item["name"] for item in sources[74:]} == {"prompt-toolkit", "wcwidth"}
    assert len(sources) == 76
    assert len(manifest["notices"]) == 21


@pytest.fixture
def current_release():
    notices = REPO_ROOT / "docs" / "release" / "notices"
    project = tomllib.loads((REPO_ROOT / "pyproject.toml").read_text(encoding="utf-8"))
    version = project["project"]["version"]
    current, _ = supplement._load_manifest(notices / f"source-manifest-{version}.json", version)
    return current, REPO_ROOT / "requirements.lock", notices, project


def test_current_release_manifest_covers_the_lock_local_swagger_and_native_notices(current_release):
    current, lock, notices, project = current_release
    sources, checked_notices = supplement._validate_manifest(current, lock, notices)
    names = {item["file"] for item in sources}
    assert {"swagger-ui-dist-5.36.0.tgz", "swagger-ui-5.36.0-source.tar.gz"} <= names
    assert len(names) == len(sources)
    assert len({item["sha256"] for item in sources if item["file"].endswith(".crate")}) == 49
    allowlist = project["tool"]["hatch"]["build"]["targets"]["sdist"]["force-include"]
    for name, _ in checked_notices:
        path = f"docs/release/notices/{name}"
        assert allowlist[path] == path


@pytest.mark.parametrize(
    ("package", "source"),
    [
        ("cryptography", "openssl-4.0.3.tar.gz"),
        ("cryptography", "pyca-infra-openssl-4.0.3-source.tar.gz"),
        ("rpds-py", "rust-src-1.98.1.tar.xz"),
        ("rpds-py", "rust-src-1.99.0.tar.xz"),
        ("cffi", "libffi-3.4.6-tagged-source.tar.gz"),
        ("cffi", "cffi-2.1.1-github-source.tar.gz"),
        ("caio", "caio-0.12.10-github-source.tar.gz"),
    ],
)
def test_current_release_rejects_missing_native_build_inputs(current_release, package, source):
    current, lock, notices, _ = current_release
    current["package_source_mappings"][package]["files"].remove(source)
    with pytest.raises(supplement.SupplementError, match=f"native build sources.*{package}"):
        supplement._validate_manifest(current, lock, notices)


def test_current_release_rejects_incomplete_rust_coverage(current_release):
    current, lock, notices, _ = current_release
    current["package_source_mappings"]["rpds-py"]["files"].remove("heck-0.5.0.crate")
    with pytest.raises(supplement.SupplementError, match="Rust crate sources.*rpds-py"):
        supplement._validate_manifest(current, lock, notices)


def test_current_release_cannot_downgrade_to_legacy_schema(current_release):
    current, lock, notices, _ = current_release
    current["schema_version"] = 2
    del current["vendored_sources"]
    with pytest.raises(supplement.SupplementError, match="requires schema version 3"):
        supplement._validate_manifest(current, lock, notices)


@pytest.mark.parametrize(
    "filename",
    [
        "caio-threadpool-NOTICE.txt",
        "CFFI-Windows-libffi-LICENSE.txt",
        "libffi-3.4.6-LICENSE.txt",
        "OpenSSL-4.0.3-LICENSE.txt",
        "Rust-native-NOTICES.txt",
    ],
)
def test_current_release_rejects_missing_native_notices(current_release, filename):
    current, lock, notices, _ = current_release
    current["notices"] = [row for row in current["notices"] if row["file"] != filename]
    with pytest.raises(supplement.SupplementError, match="native dependency notices are missing"):
        supplement._validate_manifest(current, lock, notices)
