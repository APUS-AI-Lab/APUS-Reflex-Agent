"""Check rank fusion and corpus statistics without a subprocess or a model."""

from math import log1p
import unittest

from dsh_continuum_normalization.ranking import Gram, fuse_routes, rank_documents


def bigram(term: str) -> Gram:
    return Gram(2, 'word', term, 0, len(term))


class RankingTest(unittest.TestCase):
    def test_bm25_retains_query_frequency_and_full_corpus_statistics(self) -> None:
        gram = bigram('hello world')
        corpus = {('a', 1): [gram, gram], ('b', 1): [gram], ('empty', 1): []}
        result = rank_documents([gram, gram], corpus, [('a', 1)], top_k=1)
        expected = 2 * log1p(1.5 / 2.5) * (2 * 2.2) / (2 + 1.2 * 1.75)
        self.assertAlmostEqual(result['rankedRoutes'][2][0]['score'], expected)
        self.assertEqual(result['fusedCases'][0]['recordId'], 'a')
        self.assertEqual(result['fusedCases'][0]['revision'], 1)

    def test_ties_and_constant_routes_do_not_inflate_shared_candidates(self) -> None:
        a, b, c, d, e = [(key, 1) for key in 'abcde']
        result = fuse_routes({2: {a: 3, b: 3, c: 1}, 3: {a: 4, b: 4, d: 4}, 4: {e: 2}, 5: {e: 5}}, top_k=3)
        by_id = {row['recordId']: row for row in result}
        self.assertEqual([row['recordId'] for row in result], ['a', 'b', 'd'])
        self.assertEqual([row['fusedRank'] for row in result], [1, 1, 1])
        self.assertAlmostEqual(by_id['a']['fusedScore'], 1 / 61)
        self.assertAlmostEqual(by_id['d']['fusedScore'], 1 / 61)
        self.assertEqual(by_id['a']['routeContributions'], {2: 1 / 61})

    def test_single_route_skip_rank_and_no_match(self) -> None:
        a, b, c = [(key, 1) for key in 'abc']
        result = fuse_routes({2: {a: 3, b: 3, c: 1}}, top_k=4)
        self.assertEqual([row['fusedRank'] for row in result], [1, 1, 3])
        self.assertAlmostEqual(result[-1]['fusedScore'], 1 / 63)
        unmatched = rank_documents([bigram('hello world')], {a: []}, [a], top_k=1)
        self.assertEqual(unmatched['fusedCases'], [])
        self.assertEqual(unmatched['unranked'], [{'recordId': 'a', 'revision': 1, 'reason': 'no-window-match'}])
