import tempfile
import unittest
from pathlib import Path

from engine.feedback import (
    advisory_report,
    list_stage,
    propose_hypothesis,
    recall_memory_skills,
    record_raw_feedback,
    record_usage_event,
    validate_knowledge,
)


class FeedbackLoopTests(unittest.TestCase):
    def test_separates_raw_hypotheses_and_validated_knowledge(self):
        with tempfile.TemporaryDirectory() as tmp:
            vault = Path(tmp)
            raw = record_raw_feedback(vault, "MISSING_SKILL", "my-custom-skill", "Requested during debugging")
            self.assertEqual(raw["stage"], "RAW")
            hyp = propose_hypothesis(vault, "hyp-1", "Add alias for my-custom-skill", [raw["id"]])
            self.assertEqual(hyp["stage"], "HYPOTHESIS")
            val = validate_knowledge(vault, "hyp-1", "human-review", "Confirmed alias mapping")
            self.assertEqual(val["stage"], "VALIDATED")

            self.assertEqual(len(list_stage(vault, "RAW")), 1)
            self.assertEqual(len(list_stage(vault, "HYPOTHESIS")), 1)
            self.assertEqual(len(list_stage(vault, "VALIDATED")), 1)

    def test_usage_telemetry_separates_recommended_from_selected_and_advises_promotions(self):
        with tempfile.TemporaryDirectory() as tmp:
            vault = Path(tmp)
            # Skill recommended 10 times but ignored -> must NOT be promoted
            for _ in range(10):
                record_usage_event(vault, "noisy-cold-skill", "recommended", tier="cold")
            record_usage_event(vault, "noisy-cold-skill", "selected", tier="cold", outcome="ignored")

            # Cold skill actually used 5 times -> advised for promotion to Hot
            for _ in range(5):
                record_usage_event(vault, "useful-cold-skill", "selected", tier="cold", outcome="used")

            # Hot skill used once vs hot skill never used
            record_usage_event(vault, "active-hot", "selected", tier="hot", outcome="useful")

            report = advisory_report(vault, days=30, promote_threshold=5, hot_skills=["active-hot", "stale-hot"])
            self.assertEqual(report["mode"], "advisory_only")
            self.assertEqual([x["skill"] for x in report["promote_to_hot"]], ["useful-cold-skill"])
            self.assertEqual(report["archive_from_hot"], ["stale-hot"])

    def test_memory_recall_rejects_generic_single_token_cross_domain_overlap(self):
        with tempfile.TemporaryDirectory() as tmp:
            vault = Path(tmp)
            record_usage_event(
                vault,
                "artcraft-qa",
                "selected",
                tier="core",
                outcome="used",
                task="artcraft visual verification release",
            )
            record_usage_event(
                vault,
                "album-dashboard",
                "selected",
                tier="cold",
                outcome="used",
                task="music album dashboard design",
            )

            # Unrelated database query sharing generic words ("design", "verification") must NOT recall artcraft-qa or album-dashboard
            unrelated = recall_memory_skills(vault, "postgres database schema design verification")
            self.assertEqual(unrelated, [])

            # Matching specialist query DOES recall artcraft-qa
            matched = recall_memory_skills(vault, "artcraft release qa")
            self.assertEqual([m["name"] for m in matched], ["artcraft-qa"])

    def test_loaded_event_tracked_separately_from_used(self):
        with tempfile.TemporaryDirectory() as tmp:
            vault = Path(tmp)
            record_usage_event(vault, "ffmpeg", "recommended", tier="cold", task="video production")
            record_usage_event(vault, "ffmpeg", "loaded", tier="cold", task="read_skill:ffmpeg")
            report = advisory_report(vault, days=30, promote_threshold=1)
            bucket = next(s for s in report["skills"] if s["skill"] == "ffmpeg")
            self.assertEqual(bucket["recommended"], 1)
            self.assertEqual(bucket["loaded"], 1)
            self.assertEqual(bucket["selected_used"], 0)
            self.assertEqual(report["promote_to_hot"], [])
            # Merely loading a skill without using it must not trigger memory recall
            self.assertEqual(recall_memory_skills(vault, "ffmpeg video production"), [])


if __name__ == "__main__":
    unittest.main()
