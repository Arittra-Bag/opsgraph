import re
import tomllib
from pathlib import Path


def test_pglast_wheel_links_match_both_locks():
    root = Path(__file__).resolve().parents[2]
    uv_lock = tomllib.loads((root / "uv.lock").read_text(encoding="utf-8"))
    package = next(item for item in uv_lock["package"] if item["name"] == "pglast")
    requirements = (root / "requirements.lock").read_text(encoding="utf-8")
    match = re.search(r"(?m)^pglast==(\S+) \\\n((?: +--hash=[^\n]+\n)+)", requirements)
    assert match is not None
    assert match[1] == package["version"]
    approved_hashes = set(re.findall(r"--hash=(sha256:[0-9a-f]{64})", match[2]))

    page = (root / "scripts/pglast-wheel-links.html").read_text(encoding="utf-8")
    links = re.findall(r'<a href="([^"]+)"', page)
    expected = []
    for wheel in package["wheels"]:
        url, digest = wheel["url"], wheel["hash"]
        assert url.startswith("https://files.pythonhosted.org/packages/")
        assert url.endswith(".whl")
        assert digest in approved_hashes
        expected.append(f"{url}#{digest.replace(':', '=', 1)}")
    assert expected
    assert sorted(links) == sorted(expected)
