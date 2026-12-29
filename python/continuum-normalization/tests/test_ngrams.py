"""Check window units, boundaries, and offsets into the original text."""

import unittest

from dsh_continuum_normalization.ngrams import ngrams


def grams(text: str, order: int = 2) -> list[str]:
    return [item.text for item in ngrams(text, [order], max_grams=100)]


class NgramTest(unittest.TestCase):
    def test_word_windows_are_not_character_windows(self) -> None:
        self.assertEqual(grams('Ｈｅｌｌｏ， world-from continuum'), ['hello world', 'world from', 'from continuum'])
        self.assertEqual(grams('hello world from continuum', 3), ['hello world from', 'world from continuum'])
        self.assertEqual(grams('helloworld'), [])
        self.assertEqual(grams('one two three four five six seven eight', 8), ['one two three four five six seven eight'])

    def test_character_windows_do_not_cross_boundaries(self) -> None:
        self.assertEqual(grams('今天天气怎么样', 6), ['今天天气怎么', '天天气怎么样'])
        self.assertEqual(grams('今天天气怎么样', 8), [])
        self.assertEqual(grams('支持Markdown预览'), ['支持', '预览'])
        self.assertEqual(grams('今天 天气、很好'), ['今天', '天气', '很好'])
        self.assertEqual(grams('かが 한글'), ['かが', '한글'])

    def test_compatibility_folding_preserves_utf16_source_spans(self) -> None:
        text = '🌏Ｃafé—STRAẞE'
        [window] = ngrams(text, [2], max_grams=1)
        self.assertEqual(window.text, 'café strasse')
        self.assertEqual((window.start, window.end), (2, 14))
        source = text.encode('utf-16-le')[window.start * 2:window.end * 2].decode('utf-16-le')
        self.assertEqual(source, 'Ｃafé—STRAẞE')

    def test_duplicate_occurrences_and_limits(self) -> None:
        self.assertEqual(grams('哈哈哈'), ['哈哈', '哈哈'])
        with self.assertRaisesRegex(ValueError, 'offset 1'):
            ngrams('哈哈哈', [2], max_grams=1)
        with self.assertRaises(ValueError):
            ngrams('word', [2, 2], max_grams=1)
