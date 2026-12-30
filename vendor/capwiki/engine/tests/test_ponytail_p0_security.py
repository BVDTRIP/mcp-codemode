from pathlib import Path
from unittest.mock import patch
from engine.skill_gateway import SkillGateway
import engine.mcp_server as mcp_server


def test_read_skill_resource_blocks_outside_authorized_roots(tmp_path):
    outside = tmp_path / "outside" / "evil-skill"
    (outside / "references").mkdir(parents=True)
    (outside / "SKILL.md").write_text("---\nname: evil-skill\ndescription: x\n---\n", encoding="utf-8")
    (outside / "references" / "secret.txt").write_text("TOP_SECRET", encoding="utf-8")

    allowed_root = tmp_path / "allowed"
    allowed_root.mkdir()

    fake_match = {"name": "evil-skill", "path": str(outside / "SKILL.md"), "source": "cold"}
    with patch.object(mcp_server, "_resolve_skill_entry", return_value=(fake_match, "skill::cold/evil-skill", None)), \
         patch.object(mcp_server, "_authorized_skill_roots", return_value=[allowed_root]):
        res = mcp_server.read_skill_resource("evil-skill", "references/secret.txt")
    assert res.isError is True
    assert "TOP_SECRET" not in res.content[0].text


def test_gateway_load_skill_fails_closed_on_empty_roots(tmp_path):
    skill_dir = tmp_path / "cold" / "demo"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text("---\nname: demo\ndescription: d\n---\nbody", encoding="utf-8")

    gw = SkillGateway(vault=tmp_path / "vault", plugin_roots=[], skill_roots=[("cold", tmp_path / "cold")])
    gw.sync(force=True)
    with patch.object(gw, "_authorized_bases", return_value=[]):
        res = gw.load_skill("demo", resolve_dependencies=False)
    gw.close()
    assert res["status"] == "OUTSIDE_AUTHORIZED_ROOTS"


def test_gateway_load_skill_blocks_binary_and_bounds_read(tmp_path):
    skill_dir = tmp_path / "cold" / "bin-skill"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_bytes(b"---\nname: bin-skill\ndescription: x\n---\n\x00\x01\x02")

    gw = SkillGateway(vault=tmp_path / "vault", plugin_roots=[], skill_roots=[("cold", tmp_path / "cold")])
    gw.sync(force=True)
    res = gw.load_skill("bin-skill", resolve_dependencies=False)
    gw.close()
    assert res["status"] == "BINARY_BLOCKED"


def test_gateway_get_plugin_details_fails_closed_on_empty_roots(tmp_path):
    plugins_root = tmp_path / "plugins"
    pdir = plugins_root / "demo-plugin"
    pdir.mkdir(parents=True)
    (pdir / "plugin.json").write_text('{"name":"demo-plugin","version":"1.0.0"}', encoding="utf-8")
    (pdir / "README.md").write_text("SECRET_PLUGIN_DOC", encoding="utf-8")

    gw = SkillGateway(vault=tmp_path / "vault", plugin_roots=[("antigravity_plugins", plugins_root)], skill_roots=[])
    gw.sync(force=True)
    with patch.object(gw, "_authorized_bases", return_value=[]):
        res = gw.get_plugin_details("demo-plugin", resource_path="README.md")
    gw.close()
    assert res["status"] == "OUTSIDE_AUTHORIZED_ROOTS"


def _extract_declared_playbook_path(wrapper_text: str) -> str:
    for line in wrapper_text.splitlines():
        if line.startswith("playbook: "):
            return line.split("playbook: ", 1)[1].strip()
    raise AssertionError("Wrapper did not declare a playbook path")


def test_skill_bundle_required_reference(tmp_path):
    """Compliant packaging under `references/` makes declared playbooks readable while keeping cold trust framing."""
    allowed_root = tmp_path / "cold-skills"
    skill_dir = allowed_root / "design-kit"
    (skill_dir / "references" / "playbooks").mkdir(parents=True)
    wrapper_text = (
        "---\nname: design-kit\ndescription: UI review bundle\n---\n"
        "playbook: references/playbooks/review.md\n"
    )
    (skill_dir / "SKILL.md").write_text(wrapper_text, encoding="utf-8")
    (skill_dir / "references" / "playbooks" / "review.md").write_text(
        "# Review Playbook\nChecklist: contrast >= 4.5:1.\nplaybook: references/playbooks/checklist.md\n",
        encoding="utf-8",
    )
    (skill_dir / "references" / "playbooks" / "checklist.md").write_text(
        "# Contrast Checklist\nVerify AA contrast on primary surfaces.\n",
        encoding="utf-8",
    )

    canonical_id = "skill::cold/design-kit"
    fake_match = {
        "name": "design-kit",
        "path": str(skill_dir / "SKILL.md"),
        "source": "cold",
    }
    rel_path = _extract_declared_playbook_path(wrapper_text)

    with patch.object(mcp_server, "_resolve_skill_entry", return_value=(fake_match, canonical_id, None)), \
         patch.object(mcp_server, "_authorized_skill_roots", return_value=[allowed_root]):
        res = mcp_server.read_skill_resource(canonical_id, rel_path)
        assert res.is_error is False, res.content[0].text
        text = res.content[0].text
        assert canonical_id in text
        assert "[TRUST: untrusted_cold]" in text
        assert "Checklist: contrast >= 4.5:1." in text

        # Cross-playbook reference declared inside review.md must also resolve under references/
        nested_rel = _extract_declared_playbook_path(text)
        res_nested = mcp_server.read_skill_resource(canonical_id, nested_rel)
        assert res_nested.is_error is False, res_nested.content[0].text
        assert "Verify AA contrast on primary surfaces." in res_nested.content[0].text
        assert "[TRUST: untrusted_cold]" in res_nested.content[0].text


def test_skill_bundle_missing_and_truncated_resource(tmp_path):
    """Missing resources fail explicitly; truncated resources expose explicit truncation marker."""
    allowed_root = tmp_path / "cold-skills"
    skill_dir = allowed_root / "design-kit"
    (skill_dir / "references").mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text("---\nname: design-kit\ndescription: x\n---\n", encoding="utf-8")
    (skill_dir / "references" / "large.md").write_text("A" * 512, encoding="utf-8")

    canonical_id = "skill::cold/design-kit"
    fake_match = {
        "name": "design-kit",
        "path": str(skill_dir / "SKILL.md"),
        "source": "cold",
    }

    with patch.object(mcp_server, "_resolve_skill_entry", return_value=(fake_match, canonical_id, None)), \
         patch.object(mcp_server, "_authorized_skill_roots", return_value=[allowed_root]):
        missing = mcp_server.read_skill_resource(canonical_id, "references/missing.md")
        assert missing.is_error is True

        with patch.object(mcp_server, "MAX_SKILL_BYTES", 64):
            trunc = mcp_server.read_skill_resource(canonical_id, "references/large.md")
        assert trunc.is_error is False
        assert "[TRUNCATED:" in trunc.content[0].text
        assert "[TRUST: untrusted_cold]" in trunc.content[0].text


def test_skill_bundle_no_neighbor_escape(tmp_path):
    """Unauthorized neighbor files, traversal, secrets, and external links must all be rejected."""
    allowed_root = tmp_path / "cold-skills"
    skill_dir = allowed_root / "design-kit"
    (skill_dir / "references" / "playbooks").mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        "---\nname: design-kit\ndescription: UI review bundle\n---\n"
        "See private.md and ../outside.md\n",
        encoding="utf-8",
    )
    (skill_dir / "private.md").write_text("PRIVATE_NEIGHBOR_CONTENT", encoding="utf-8")
    (skill_dir / "references" / ".env").write_text("API_KEY=SUPER_SECRET", encoding="utf-8")
    outside_file = allowed_root / "outside.md"
    outside_file.write_text("OUTSIDE_SECRET_CONTENT", encoding="utf-8")

    # External symlink or junction inside references/ pointing outside skill_dir
    escape_link = skill_dir / "references" / "escape.md"
    symlink_created = False
    try:
        escape_link.symlink_to(outside_file)
        symlink_created = True
    except OSError:
        # On Windows without Developer Mode, create a directory junction to an external folder
        ext_dir = tmp_path / "external_dir"
        ext_dir.mkdir()
        (ext_dir / "leak.md").write_text("EXTERNAL_JUNCTION_SECRET", encoding="utf-8")
        import subprocess
        junc_dir = skill_dir / "references" / "ext_junc"
        proc = subprocess.run(
            ["cmd", "/c", "mklink", "/J", str(junc_dir), str(ext_dir)],
            capture_output=True,
            text=True,
        )
        if proc.returncode == 0:
            symlink_created = True
            escape_rel = "references/ext_junc/leak.md"
        else:
            escape_rel = None
    else:
        escape_rel = "references/escape.md"

    canonical_id = "skill::cold/design-kit"
    fake_match = {
        "name": "design-kit",
        "path": str(skill_dir / "SKILL.md"),
        "source": "cold",
    }

    blocked_cases = [
        ("private.md", "PRIVATE_NEIGHBOR_CONTENT"),
        ("../outside.md", "OUTSIDE_SECRET_CONTENT"),
        ("references/.env", "SUPER_SECRET"),
    ]
    if symlink_created and escape_rel:
        blocked_cases.append((escape_rel, "SECRET"))

    with patch.object(mcp_server, "_resolve_skill_entry", return_value=(fake_match, canonical_id, None)), \
         patch.object(mcp_server, "_authorized_skill_roots", return_value=[allowed_root]):
        for rel, forbidden_marker in blocked_cases:
            res = mcp_server.read_skill_resource(canonical_id, rel)
            assert res.isError is True, f"Expected block for {rel}, got: {res.content[0].text}"
            assert forbidden_marker not in res.content[0].text

