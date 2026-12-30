import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from engine.mcp_server import MAX_SKILL_BYTES, _default_client, _telemetry_enabled, read_skill, read_skill_resource, search_skills

ROUTER_CLI = Path(os.environ.get("ACW_ROUTER_SCRIPT") or str(Path.home() / ".graphify" / "runtime" / "scripts" / "agent_skill_router.py"))


class McpAndCompactTests(unittest.TestCase):
    def setUp(self):
        self._prev = os.environ.get("CAPABILITY_WIKI_NO_TELEMETRY")
        os.environ["CAPABILITY_WIKI_NO_TELEMETRY"] = "1"

    def tearDown(self):
        if self._prev is None:
            os.environ.pop("CAPABILITY_WIKI_NO_TELEMETRY", None)
        else:
            os.environ["CAPABILITY_WIKI_NO_TELEMETRY"] = self._prev

    def test_search_skills_scope_task_vs_plan(self):
        q = "render video mp4 with hyperframes and color grade"
        res_task = search_skills(query=q, scope="task")
        md_task = res_task.content[0].text
        task_items = res_task.structured_content["run"]["items"]
        self.assertLessEqual(len([it for it in task_items if it.get("provenance") != "MEM"]), 3)
        self.assertLessEqual(len(task_items), 4)
        self.assertNotIn("Workflow `", md_task)
        self.assertNotIn("workflow", res_task.structured_content["run"])
        self.assertNotIn("Match:", md_task)

        res_plan = search_skills(query=q, scope="plan")
        md_plan = res_plan.content[0].text
        plan_items = res_plan.structured_content["run"]["items"]
        self.assertLessEqual(len([it for it in plan_items if it.get("provenance") != "MEM"]), 5)
        self.assertLessEqual(len(plan_items), 7)
        self.assertIn("Workflow `video-production-pipeline`", md_plan)
        self.assertIn("superpowers-entry: `using-video-superpowers`", md_plan)
        self.assertIn("workflow", res_plan.structured_content["run"])

    def test_read_skill_and_resource_safety(self):
        bad1 = read_skill("../etc/passwd")
        self.assertTrue(bad1.is_error)
        bad2 = read_skill(r"C:\Windows\win.ini")
        self.assertTrue(bad2.is_error)

        ok = read_skill("media-use")
        self.assertFalse(ok.is_error)
        self.assertIn("## Resources", ok.content[0].text)
        self.assertIn("references/memory.md", ok.content[0].text)

        res_ok = read_skill_resource("media-use", "references/memory.md")
        self.assertFalse(res_ok.is_error)
        self.assertIn("media-use", res_ok.content[0].text)

        res_bad = read_skill_resource("media-use", "../../.ssh/id_rsa")
        self.assertTrue(res_bad.is_error)
        res_abs = read_skill_resource("media-use", "/etc/passwd")
        self.assertTrue(res_abs.is_error)

        with tempfile.TemporaryDirectory() as tmp:
            skill_dir = Path(tmp)
            (skill_dir / "SKILL.md").write_text("---\nname: tmp\n---\n", encoding="utf-8")
            (skill_dir / "assets").mkdir()
            (skill_dir / "assets" / "icon.bin").write_bytes(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR")
            with patch("engine.mcp_server._resolve_skill_entry", return_value=({"path": str(skill_dir / "SKILL.md")}, "skill::tmp", None)), \
                 patch("engine.mcp_server._authorized_skill_roots", return_value=[skill_dir.resolve()]):
                res_bin = read_skill_resource("tmp", "assets/icon.bin")
                self.assertTrue(res_bin.is_error)
                self.assertIn("Binary resource blocked", res_bin.content[0].text)

                # Multi-byte UTF-8 boundary truncation test (> MAX_SKILL_BYTES)
                (skill_dir / "references").mkdir()
                big_text = ("a" * (MAX_SKILL_BYTES - 1)) + "àèìòù" * 20
                (skill_dir / "references" / "big.md").write_text(big_text, encoding="utf-8")
                res_big = read_skill_resource("tmp", "references/big.md")
                self.assertFalse(res_big.is_error)
                self.assertIn("[TRUNCATED:", res_big.content[0].text)

    def test_default_client_env_var(self):
        with patch.dict(os.environ, {"ACW_CLIENT": "codex"}):
            self.assertEqual(_default_client(None), "codex")
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("ACW_CLIENT", None)
            self.assertEqual(_default_client(None), "antigravity")

    def test_search_skills_includes_real_memory_recalls(self):
        mem = [{
            "name": "ponytail",
            "canonical_id": "skill::antigravity_plugins/ponytail",
            "tier": "MEM",
            "reason": "Memoria: usata 3x negli ultimi 30g",
        }]
        with patch("engine.mcp_server.recall_memory_skills", return_value=mem):
            res = search_skills(query="simple yagni code", scope="task")
        items = res.structured_content["run"]["items"]
        mem_items = [it for it in items if it["name"] == "ponytail"]
        self.assertEqual(len(mem_items), 1)
        self.assertEqual(mem_items[0]["provenance"], "MEM")
        self.assertEqual(mem_items[0]["state"], "memory_recall")
        self.assertNotEqual(items[0]["name"], "ponytail")
        self.assertIn("ponytail", res.content[0].text)

    def test_telemetry_guard(self):
        os.environ["CAPABILITY_WIKI_NO_TELEMETRY"] = "1"
        self.assertFalse(_telemetry_enabled())
        os.environ["CAPABILITY_WIKI_NO_TELEMETRY"] = "0"
        self.assertTrue(_telemetry_enabled())

    def test_cli_compact_vs_full_and_scope(self):
        env = dict(os.environ, CAPABILITY_WIKI_NO_TELEMETRY="1")
        q = "write detailed implementation plan"
        p_task = subprocess.run(
            [sys.executable, "-B", str(ROUTER_CLI), "route", "--client", "antigravity", "--task", q, "--scope", "task"],
            capture_output=True, text=True, encoding="utf-8", env=env, check=True,
        )
        p_full = subprocess.run(
            [sys.executable, "-B", str(ROUTER_CLI), "route", "--client", "antigravity", "--task", q, "--full"],
            capture_output=True, text=True, encoding="utf-8", env=env, check=True,
        )
        self.assertLess(len(p_task.stdout), len(p_full.stdout))
        d_task = json.loads(p_task.stdout)
        self.assertLessEqual(len(d_task["recommendations"]), 3)
        self.assertNotIn("workflow", d_task)
        m0 = d_task["recommendations"][0]["resolution"]["matches"][0]
        self.assertNotIn("locations", m0)
        self.assertIn("description", m0)

    def test_mcp_and_cli_accept_context_parameter(self):
        res_mcp = search_skills(
            query="packaging installer cross-platform distribution",
            context="Makepad Rust desktop UI",
            scope="task",
        )
        top_names = [it["name"] for it in res_mcp.structured_content["run"]["items"]]
        self.assertIn("makepad-deployment", top_names)

        env = dict(os.environ, CAPABILITY_WIKI_NO_TELEMETRY="1")
        p_ctx = subprocess.run(
            [
                sys.executable,
                "-B",
                str(ROUTER_CLI),
                "route",
                "--client",
                "antigravity",
                "--task",
                "packaging installer cross-platform distribution",
                "--context",
                "Makepad Rust desktop UI",
                "--scope",
                "task",
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            env=env,
            check=True,
        )
        d_ctx = json.loads(p_ctx.stdout)
        cli_names = [r["name"] for r in d_ctx["recommendations"]]
        self.assertIn("makepad-deployment", cli_names[:2])
        self.assertTrue(cli_names[0].startswith("makepad-"))
        self.assertIn("reason", d_ctx["recommendations"][0])

    def test_search_skills_batch_multi_context_dedup_no_artificial_cap(self):
        slots = [
            {"context": "planning", "query": "write detailed implementation plan before coding"},
            {"context": "a11y", "query": "accessibility aria keyboard contrast"},
            {"context": "database", "query": "postgres sql schema migrations"},
            {"context": "debugging", "query": "javascript memory leak heap snapshot"},
            {"context": "writing", "query": "remove ai slop human direct prose"},
            {"context": "packaging", "query": "packaging installer cross-platform distribution"},
            {"context": "empty-slot", "query": "   "},
        ]
        res = search_skills(queries=slots, scope="task")
        run = res.structured_content["run"]
        md = res.content[0].text
        # All 6 non-empty contexts must be preserved (no artificial 5-context cap)
        self.assertEqual(len(run["groups"]), 6)
        # No duplicate skills across contexts
        all_names = [it["name"].casefold() for g in run["groups"] for it in g["items"]]
        self.assertEqual(len(all_names), len(set(all_names)))
        # Compact output: no raw filesystem Path lines, includes grouped headers
        self.assertNotIn("Path:", md)
        self.assertIn("### planning", md)
        self.assertIn("### packaging", md)

    def test_search_skills_batch_all_empty_returns_empty_state(self):
        res = search_skills(queries=[{"context": "blank", "query": "   "}], scope="task")
        self.assertEqual(res.structured_content["run"]["state"], "empty")
        self.assertEqual(res.structured_content["run"]["items"], [])

    def test_read_skill_logs_loaded_and_emits_skill_loaded_event(self):
        with patch("engine.mcp_server._safe_log_usage") as mock_log:
            res = read_skill("media-use")
        self.assertFalse(res.is_error)
        sc = res.structured_content
        self.assertEqual(sc["event"], "skill_loaded")
        self.assertEqual(sc["skill"], "media-use")
        self.assertGreater(sc["bytes"], 0)
        self.assertIn("truncated", sc)
        mock_log.assert_called_once()
        self.assertEqual(mock_log.call_args.args[1], "loaded")
        self.assertEqual(mock_log.call_args.kwargs.get("outcome", ""), "")


if __name__ == "__main__":
    unittest.main()


def test_search_skills_exposes_only_verified_advisory_subrouters(tmp_path, monkeypatch):
    import json
    from unittest.mock import patch
    from engine import mcp_server
    index = tmp_path / "output" / "subrouters.json"
    index.parent.mkdir()
    index.write_text(json.dumps({"version": 1, "subrouters": [{"id": "video", "parent_id": "skill::router/video", "parent_revision": "a" * 64, "children": [{"canonical_id": "skill::video/edit", "source_revision": "b" * 64, "triggers": ["edit video timeline"], "purpose": "edit video timeline"}]}]}), encoding="utf-8")
    raw = {"recommendations": [{"canonical_id": "skill::router/video", "source_revision": "a" * 64}], "requested": []}
    monkeypatch.setattr(mcp_server, "VAULT", tmp_path)
    monkeypatch.setattr(
        mcp_server,
        "_subrouter_suggestions",
        lambda query, context, payload: [{"child": {"canonical_id": "skill::video/edit"}, "advisory_only": True}],
    )
    with patch("engine.mcp_server.ensure_fresh_inventory"), patch("engine.mcp_server.Registry"), patch("engine.mcp_server.load_antigravity_catalog", return_value={}), patch("engine.mcp_server.route_structured", return_value=raw), patch("engine.mcp_server.recall_memory_skills", return_value=[]), patch("engine.mcp_server._memory_mode", return_value="legacy"):
        response = mcp_server.search_skills(query="edit video timeline", scope="task")
    assert response.structured_content["run"]["subrouters"][0]["child"]["canonical_id"] == "skill::video/edit"
    assert response.structured_content["run"]["subrouters"][0]["advisory_only"] is True
