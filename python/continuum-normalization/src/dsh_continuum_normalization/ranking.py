"""Build seven independent BM25 rankings and fuse their competition ranks."""

from collections import Counter, defaultdict
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass
from math import fsum, isfinite, log1p
from typing import Literal, TypedDict

ORDERS = tuple(range(2, 9))
RecordKey = tuple[str, int]
Term = tuple[str, str]


@dataclass(frozen=True, slots=True)
class Gram:
    """One window and its half-open UTF-16 span in the original text."""

    order: int
    kind: Literal['word', 'cjk']
    text: str
    start: int
    end: int


class Identity(TypedDict):
    recordId: str
    revision: int


class Match(Identity):
    score: float
    rank: int
    matchedTerms: list[Term]
    sourceSpans: list[tuple[int, int]]


class Fused(Identity):
    fusedRank: int
    fusedScore: float
    routeContributions: dict[int, float]


class Unranked(Identity):
    reason: Literal['no-window-match', 'no-fusion-contribution']


class Ranking(TypedDict):
    rankedRoutes: dict[int, list[Match]]
    fusedCases: list[Fused]
    unranked: list[Unranked]


def competition(scores: Mapping[RecordKey, float]) -> Iterable[tuple[RecordKey, int, float]]:
    """Give equal scores one rank, leaving gaps for the intervening rows."""
    previous: float | None = None
    rank = 0
    for position, (key, score) in enumerate(sorted(scores.items(), key=lambda entry: (-entry[1], entry[0])), 1):
        if score != previous:
            rank = position
            previous = score
        yield key, rank, score


def route_contributions(
    routes: Mapping[object, Mapping[RecordKey, float]], *, k: int = 60,
    weights: Mapping[object, float] | None = None,
) -> tuple[dict[RecordKey, dict[object, float]], dict[RecordKey, float]]:
    """Apply competition ranks, dropping a non-unique record's share of a constant route."""
    weights = {} if weights is None else weights
    if k < 0 or any(not isfinite(weight) or weight <= 0 for weight in weights.values()):
        raise ValueError('RRF requires nonnegative k and positive weights')
    appearances = Counter(key for route in routes.values() for key in route)
    contributions: dict[RecordKey, dict[object, float]] = defaultdict(dict)
    for route_id, scores in sorted(routes.items(), key=lambda entry: repr(entry[0])):
        tied = len(set(scores.values())) <= 1
        for key, rank, _ in competition(scores):
            if not tied or appearances[key] == 1:
                contributions[key][route_id] = weights.get(route_id, 1.0) / (k + rank)
    return dict(contributions), {key: fsum(parts.values()) for key, parts in contributions.items()}


def fuse_records(
    routes: Mapping[object, Mapping[RecordKey, float]], *, top_k: int | None = None, max_items: int | None = None,
    k: int = 60, weights: Mapping[object, float] | None = None,
) -> tuple[list[Fused], dict[RecordKey, dict[object, float]]]:
    """Fuse routes of any identifier and return rows plus the full per-route contribution map."""
    contributions, fused_scores = route_contributions(routes, k=k, weights=weights)
    if top_k is not None and top_k < 1:
        raise ValueError('Rank depth must be positive')
    if max_items is not None and max_items < 1:
        raise ValueError('Item capacity must be positive')
    depth = len(fused_scores) if top_k is None else top_k
    rows = [Fused(recordId=key[0], revision=key[1], fusedRank=rank, fusedScore=score,
                  routeContributions=contributions[key])
            for key, rank, score in competition(fused_scores) if rank <= depth]
    return (rows if max_items is None else rows[:max_items]), contributions


def fuse_routes(
    routes: Mapping[object, Mapping[RecordKey, float]], *, top_k: int | None = None, max_items: int | None = None,
    k: int = 60, weights: Mapping[object, float] | None = None,
) -> list[Fused]:
    """Keep positive contributions; rank depth includes ties while item capacity truncates stably."""
    return fuse_records(routes, top_k=top_k, max_items=max_items, k=k, weights=weights)[0]


def score_windows(
    query: Sequence[Gram], *, total: int, lengths: Mapping[int, Mapping[RecordKey, int]],
    document_freq: Mapping[int, Mapping[Term, int]], postings: Mapping[int, Mapping[Term, Mapping[RecordKey, Sequence[tuple[int, int]]]]],
    eligible: Iterable[RecordKey], k1: float = 1.2, b: float = 0.75,
    total_lengths: Mapping[int, int] | None = None, idf: Callable[[int, Term], float] | None = None,
) -> tuple[dict[int, dict[RecordKey, float]], dict[int, dict[RecordKey, dict]]]:
    """Score the supplied per-window statistics without re-reading the corpus or applying RRF."""
    if not isfinite(k1) or k1 <= 0 or not 0 <= b <= 1:
        raise ValueError('BM25 requires positive k1 and b between zero and one')
    requested: dict[int, Counter[Term]] = {order: Counter() for order in ORDERS}
    for gram in query:
        requested[gram.order][(gram.kind, gram.text)] += 1
    targets = set(eligible)
    scores: dict[int, dict[RecordKey, float]] = {}
    details: dict[int, dict[RecordKey, dict]] = {}
    for order in ORDERS:
        totals = lengths.get(order, {})
        mean = (total_lengths[order] / total if total_lengths else sum(totals.values()) / total) if total else 0.0
        parts: dict[RecordKey, list[float]] = defaultdict(list)
        matches: dict[RecordKey, list[Term]] = defaultdict(list)
        spans: dict[RecordKey, list[tuple[int, int]]] = defaultdict(list)
        if total and mean:
            for term, qtf in sorted(requested[order].items()):
                hits = postings.get(order, {}).get(term, {})
                df = document_freq.get(order, {}).get(term, 0)
                if not df:
                    continue
                term_idf = idf(order, term) if idf is not None else log1p((total - df + 0.5) / (df + 0.5))
                for key in sorted(targets.intersection(hits)):
                    posting = hits[key]
                    if isinstance(posting, tuple) and len(posting) == 2 and isinstance(posting[0], int):
                        frequency, locations = posting
                    else:
                        locations = posting
                        frequency = locations if isinstance(locations, int) else len(locations)
                    denom = frequency + k1 * (1 - b + b * totals.get(key, 0) / mean)
                    parts[key].append(qtf * term_idf * frequency * (k1 + 1) / denom)
                    matches[key].append(term)
                    if not isinstance(locations, int):
                        spans[key].extend(locations)
        scores[order] = {key: fsum(values) for key, values in parts.items()}
        details[order] = {key: {'matchedTerms': matches[key], 'sourceSpans': sorted(set(spans[key]))} for key in parts}
    return scores, details


def rank_documents(
    query: Sequence[Gram], corpus: Mapping[RecordKey, Sequence[Gram]], candidates: Iterable[RecordKey], *,
    top_k: int, k1: float = 1.2, b: float = 0.75, rrf_k: int = 60, weights: Mapping[int, float] | None = None,
) -> Ranking:
    """Rank only eligible candidates; postings and length statistics cover all authorized records."""
    if not isfinite(k1) or k1 <= 0 or not 0 <= b <= 1:
        raise ValueError('BM25 requires positive k1 and b between zero and one')
    eligible = set(candidates)
    if not eligible <= corpus.keys():
        raise ValueError('Every candidate must identify a revision in the authorized corpus')
    requested: dict[int, Counter[Term]] = {order: Counter() for order in ORDERS}
    for gram in query:
        requested[gram.order][(gram.kind, gram.text)] += 1
    lengths: dict[int, dict[RecordKey, int]] = {order: {} for order in ORDERS}
    postings: dict[int, dict[Term, dict[RecordKey, list[tuple[int, int]]]]] = {
        order: defaultdict(dict) for order in ORDERS
    }
    for key, grams in corpus.items():
        for gram in grams:
            order, term = gram.order, (gram.kind, gram.text)
            lengths[order][key] = lengths[order].get(key, 0) + 1
            if term in requested[order]:
                postings[order][term].setdefault(key, []).append((gram.start, gram.end))
    document_freq = {order: {term: len(hits) for term, hits in postings[order].items()} for order in ORDERS}
    scores, details = score_windows(query, total=len(corpus), lengths=lengths, document_freq=document_freq,
                                    postings=postings, eligible=eligible, k1=k1, b=b)
    ranked = {order: [Match(recordId=key[0], revision=key[1], score=score, rank=rank,
                            matchedTerms=details[order][key]['matchedTerms'],
                            sourceSpans=details[order][key]['sourceSpans'])
                      for key, rank, score in competition(scores[order])]
              for order in ORDERS}
    depth = len(eligible) or 1
    if top_k < 1:
        raise ValueError('Rank depth must be positive')
    fused = fuse_routes(scores, top_k=depth, k=rrf_k, weights=weights)
    matched = {key for route in scores.values() for key in route}
    scored = {(row['recordId'], row['revision']) for row in fused}
    return Ranking(rankedRoutes=ranked, fusedCases=[row for row in fused if row['fusedRank'] <= top_k], unranked=[
        Unranked(recordId=key[0], revision=key[1],
                 reason='no-fusion-contribution' if key in matched else 'no-window-match')
        for key in sorted(eligible - scored)
    ])
