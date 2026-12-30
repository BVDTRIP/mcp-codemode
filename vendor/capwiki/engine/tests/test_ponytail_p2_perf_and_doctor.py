from unittest.mock import patch
from engine.skill_gateway import SkillGateway
from engine.maintenance import doctor


def test_gateway_sync_respects_monotonic_ttl(tmp_path):
    gw = SkillGateway(vault=tmp_path / "vault", plugin_roots=[], skill_roots=[])
    gw.sync(force=True)
    with patch.object(gw, "_compute_fingerprint", wraps=gw._compute_fingerprint) as spy:
        gw.search_skills_unified("demo")
        gw.search_plugins("demo")
    gw.close()
    assert spy.call_count == 0


def test_doctor_bounds_diagnostic_lists_by_default(tmp_path):
    from unittest.mock import MagicMock
    fake_reg = MagicMock()
    fake_reg.db.execute.return_value.fetchone.return_value = ("ok",)
    fake_reg.db.execute.return_value.fetchall.return_value = []
    fake_reg.db.execute.return_value.__iter__.return_value = iter([])
    fake_reg.counts.return_value = {"skills": 0}
    fake_reg.errors = [{"path": f"p{i}", "cause": "YAML_MISSING", "error": "missing"} for i in range(120)]

    rep = doctor(fake_reg, tmp_path)
    assert rep["scan_diagnostics_total"] == 120
    assert len(rep["scan_diagnostics"]) <= 50

    rep_verbose = doctor(fake_reg, tmp_path, verbose=True)
    assert len(rep_verbose["scan_diagnostics"]) == 120
