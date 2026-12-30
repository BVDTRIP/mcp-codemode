from unittest.mock import MagicMock
from engine.wiki_index import GRAPH_BOOST_EDGE_WEIGHTS, WikiIndex


def test_graph_boost_includes_mcp_edge_types():
    assert "exposes_mcp_server" in GRAPH_BOOST_EDGE_WEIGHTS
    assert "plugin_mcp_server" in GRAPH_BOOST_EDGE_WEIGHTS


def test_unified_store_cache_survives_happy_path():
    idx = WikiIndex.__new__(WikiIndex)
    idx._graph_stores = {}
    idx._graph_lock = __import__("threading").Lock()
    fake_store = MagicMock()
    fake_store.get_1hop_neighbors.return_value = []
    idx._get_unified_store = MagicMock(return_value=fake_store)
    idx._evict_unified_store = MagicMock()

    ranked = [{"canonical_id": "skill::a/b", "name": "b", "score": -10.0}]
    idx._apply_1hop_graph_boost(ranked, caller_client="antigravity", excluded=set(), dedup=True, limit=5, carbon=False)
    idx._evict_unified_store.assert_not_called()
