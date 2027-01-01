"""Form overlapping CJK character and Latin word windows with original offsets."""

from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from typing import Literal
from unicodedata import normalize

import regex

from .ranking import Gram, ORDERS

_GRAPHEME = regex.compile(r'\X')
_CJK = regex.compile(
    r'(?V1)[[\p{L}\p{M}\p{N}]&&[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]]'
)
_WORD = regex.compile(r'(?V1)[[\p{L}&&\p{scx=Latin}]\p{M}\p{N}]')
_SEPARATOR = regex.compile(r'[\p{P}\s]')
Unit = tuple[str, int, int]
Kind = Literal['word', 'cjk']


@dataclass(frozen=True, slots=True)
class DocumentWindows:
    """Seven-window counts, postings, and any source range left unexamined."""

    lengths: dict[int, int]
    postings: dict[tuple[int, str], tuple[int, list[tuple[int, int]]]]
    complete: bool
    unexamined: list[tuple[int, int, str]]


def _folded(text: str) -> Iterator[Unit]:
    # Compatibility decomposition can make adjacent original graphemes compose.
    decomposed: list[str] = []
    source: list[tuple[int, int]] = []
    offset = 0
    for segment in _GRAPHEME.finditer(text):
        original = segment[0]
        end = offset + len(original.encode('utf-16-le')) // 2
        value = normalize('NFKD', original)
        decomposed.append(value)
        source.extend([(offset, end)] * len(value))
        offset = end
    for segment in _GRAPHEME.finditer(''.join(decomposed)):
        start, end = source[segment.start()][0], source[segment.end() - 1][1]
        for char in normalize('NFC', segment[0]).casefold():
            yield char, start, end


def _runs(text: str) -> Iterator[tuple[Kind, list[Unit]]]:
    run: list[Unit] = []
    word: list[Unit] = []
    for char, start, end in _folded(text):
        if _CJK.fullmatch(char):
            if word:
                run.append((''.join(item[0] for item in word), word[0][1], word[-1][2]))
                word = []
            if run and kind != 'cjk':
                yield kind, run
                run = []
            kind = 'cjk'
            run.append((char, start, end))
        elif _WORD.fullmatch(char):
            if run and kind != 'word':
                yield kind, run
                run = []
            kind = 'word'
            word.append((char, start, end))
        else:
            if word:
                run.append((''.join(item[0] for item in word), word[0][1], word[-1][2]))
                word = []
            if run and (kind == 'cjk' or not _SEPARATOR.fullmatch(char)):
                yield kind, run
                run = []
    if word:
        run.append((''.join(item[0] for item in word), word[0][1], word[-1][2]))
    if run:
        yield kind, run


def _windows(text: str, orders: Sequence[int]) -> Iterator[Gram]:
    for kind, units in _runs(text):
        glue = '' if kind == 'cjk' else ' '
        for order in orders:
            for start in range(len(units) - order + 1):
                window = units[start:start + order]
                yield Gram(order, kind, glue.join(unit[0] for unit in window), window[0][1], window[-1][2])


def _validate(orders: Sequence[int], max_grams: int) -> None:
    if max_grams < 1 or not orders or len(set(orders)) != len(orders) or any(n not in ORDERS for n in orders):
        raise ValueError('Expected unique window orders from 2 to 8 and a positive limit')


class WindowBudgetExceeded(ValueError):
    """The request needs more text windows than its budget permits."""


def ngrams(text: str, orders: Sequence[int] = ORDERS, *, max_grams: int) -> list[Gram]:
    """Return complete windows, or reject the entire text when the limit is exceeded."""
    _validate(orders, max_grams)
    grams: list[Gram] = []
    for gram in _windows(text, orders):
        if len(grams) >= max_grams:
            raise WindowBudgetExceeded(f'Text exceeds {max_grams} windows at UTF-16 offset {gram.start}')
        grams.append(gram)
    return grams


def document_windows(
    text: str, orders: Sequence[int] = ORDERS, *, max_grams: int, max_source_spans: int | None = None,
) -> DocumentWindows:
    """Aggregate windows per term and stop at a budget without claiming the prefix is complete."""
    _validate(orders, max_grams)
    lengths = {order: 0 for order in ORDERS}
    postings: dict[tuple[int, str], tuple[int, list[tuple[int, int]]]] = {}
    unexamined: list[tuple[int, int, str]] = []
    examined = 0
    capped_terms: set[tuple[int, str]] = set()
    for gram in _windows(text, orders):
        if examined >= max_grams:
            unexamined.append((gram.start, len(text.encode('utf-16-le')) // 2, 'max-grams'))
            break
        examined += 1
        lengths[gram.order] = lengths.get(gram.order, 0) + 1
        term = (gram.order, gram.text)
        frequency, spans = postings.get(term, (0, []))
        if max_source_spans is None or len(spans) < max_source_spans:
            spans = [*spans, (gram.start, gram.end)]
        elif term not in capped_terms:
            capped_terms.add(term)
            unexamined.append((gram.start, gram.end, 'max-source-spans'))
        postings[term] = (frequency + 1, spans)
    return DocumentWindows(lengths=lengths, postings=postings, complete=not unexamined, unexamined=unexamined)
