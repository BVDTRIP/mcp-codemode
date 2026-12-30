"""Vendored-subset pytest policy for mcp-codemode (single source of truth; CI just runs `pytest`).

Modules ignored at collection because they depend on files that are NOT vendored here:
- test_portability_hygiene.py / test_skill_vault_bundle.py: audit the upstream repo layout.
- test_capwiki_review_blockers.py / test_registration_safety.py: import scripts.install_capwiki_bundle.
- test_contextual_discovery.py: needs eval/eval_contextual_scenarios.json.
Tests skipped individually:
- test_conoscenza_base_...: needs the upstream CapWiki/Conoscenza.base knowledge file.
"""

import pytest

collect_ignore = [
    "test_portability_hygiene.py",
    "test_skill_vault_bundle.py",
    "test_capwiki_review_blockers.py",
    "test_registration_safety.py",
    "test_contextual_discovery.py",
]

_SKIP_NAMES = {
    "test_conoscenza_base_and_wiki_sources_consistency_and_empty_dirs_cleaned": "needs upstream CapWiki/Conoscenza.base (not vendored)",
}


def pytest_collection_modifyitems(config, items):
    for item in items:
        reason = _SKIP_NAMES.get(item.name)
        if reason:
            item.add_marker(pytest.mark.skip(reason=reason))
