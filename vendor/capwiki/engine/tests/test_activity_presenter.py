import unittest

from engine.activity_presenter import (
    STATES,
    normalize_router_payload,
    render_markdown,
)


class ActivityPresenterTests(unittest.TestCase):
    def test_distinguishes_all_operational_states(self):
        payload = {
            "backend_used": "capability-wiki",
            "router_ms": 142.5,
            "requested": [{"requested": "writing-plans", "status": "FOUND", "matches": [{"source": "plugin_cache"}]}],
            "selected_skills": [{"name": "executing-plans"}],
            "recommendations": [
                {
                    "name": "executing-plans",
                    "canonical_id": "skill::antigravity_warm/executing-plans",
                    "matched_domain": "planning-architecture",
                    "reason": "Dominio: planning · match su scopo/when_to_use",
                },
                {"name": "brainstorming", "canonical_id": "skill::plugin_cache/superpowers/brainstorming"},
            ],
            "workflow": {
                "pattern": "plan-and-execute",
                "ordered_steps": [{"role": "piano", "skill_name": "writing-plans"}],
            },
        }
        act = normalize_router_payload(
            payload,
            query="scrivi un piano",
            loaded_skills={"executing-plans"},
            used_skills={"writing-plans"},
            memory_items=[{"name": "memoria-ia-locale", "reason": "Usata in sessione precedente"}],
        )
        self.assertEqual(act["system"], "combined")
        by_name = {it["name"]: it["state"] for it in act["items"]}
        self.assertEqual(by_name["writing-plans"], "used")
        self.assertEqual(by_name["executing-plans"], "loaded")
        self.assertEqual(by_name["brainstorming"], "candidate")
        self.assertEqual(by_name["memoria-ia-locale"], "memory_recall")
        exec_item = next(it for it in act["items"] if it["name"] == "executing-plans")
        self.assertEqual(exec_item["matched_domain"], "planning-architecture")
        self.assertEqual(exec_item["reason"], "Dominio: planning · match su scopo/when_to_use")

    def test_handles_empty_and_fallback_and_long_names(self):
        empty_act = normalize_router_payload({"backend_used": "capability-wiki", "recommendations": [], "requested": []}, query="xyz")
        self.assertEqual(empty_act["state"], "empty")
        self.assertIn("Nessuna", render_markdown(empty_act))

        fb_act = normalize_router_payload(
            {"backend_used": "legacy-fallback", "diagnostics": [{"status": "CAPABILITY_WIKI_UNAVAILABLE"}]},
            query="test fallback",
        )
        self.assertEqual(fb_act["state"], "error_fallback")
        self.assertIn("Fallback", render_markdown(fb_act))
        self.assertGreaterEqual(len(STATES), 9)

    def test_render_markdown_omits_path_and_renders_grouped_contexts(self):
        activity = {
            "system": "router",
            "state": "found",
            "query": "multi-context (2)",
            "backend": "capability-wiki",
            "latency_ms": 42.0,
            "items": [
                {
                    "name": "ffmpeg",
                    "tier": "COLD",
                    "state": "candidate",
                    "canonical_id": "skill::cold/ffmpeg",
                    "description": "Video encoding and rendering",
                    "path": "/tmp/fake/SKILL.md",
                },
                {
                    "name": "astryx",
                    "tier": "HOT",
                    "state": "candidate",
                    "canonical_id": "skill::hot/astryx",
                    "description": "UI design system",
                    "path": "/tmp/fake2/SKILL.md",
                },
            ],
            "groups": [
                {
                    "context": "video",
                    "query": "ffmpeg render",
                    "items": [
                        {
                            "name": "ffmpeg",
                            "tier": "COLD",
                            "state": "candidate",
                            "canonical_id": "skill::cold/ffmpeg",
                            "description": "Video encoding and rendering",
                            "path": "/tmp/fake/SKILL.md",
                        }
                    ],
                },
                {
                    "context": "ui",
                    "query": "astryx components",
                    "items": [
                        {
                            "name": "astryx",
                            "tier": "HOT",
                            "state": "candidate",
                            "canonical_id": "skill::hot/astryx",
                            "description": "UI design system",
                            "path": "/tmp/fake2/SKILL.md",
                        }
                    ],
                },
            ],
        }
        md = render_markdown(activity, variant="unified", scope="task")
        self.assertNotIn("Path:", md)
        self.assertIn("### video", md)
        self.assertIn("### ui", md)
        self.assertIn("scarta le altre senza chiamare `read_skill`", md)


if __name__ == "__main__":
    unittest.main()
