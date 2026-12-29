"""Exercise the private JSON-RPC request and response contract."""

from io import BytesIO
import json
import unittest

from dsh_continuum_normalization.worker import serve


class WorkerTest(unittest.TestCase):
    def test_ranks_only_the_requested_revision_without_echoing_full_text(self) -> None:
        def call(request_id: int, method: str, params: dict) -> bytes:
            return json.dumps({'id': request_id, 'jsonrpc': '2.0', 'method': method, 'params': params}).encode() + b'\n'

        corpus = [{'recordId': 'a', 'revision': 1, 'content': 'train service'},
                  {'recordId': 'b', 'revision': 1, 'content': 'train service private suffix'}]
        request = {'version': 1, 'query': 'train service', 'topK': 1, 'corpus': corpus,
                   'candidates': [{'recordId': 'a', 'revision': 1}]}
        source = BytesIO(call(1, 'continuum.rank', {**request, 'candidates': [{'recordId': 'a', 'revision': 2}]})
                         + call(2, 'continuum.rank', request))
        response = BytesIO()
        serve(source, response, max_frame_bytes=8192, max_grams=128)
        rejected, accepted = map(json.loads, response.getvalue().splitlines())
        self.assertEqual(rejected['error']['code'], -32602)
        self.assertEqual(accepted['id'], 2)
        self.assertEqual([row['recordId'] for row in accepted['result']['fusedCases']], ['a'])
        self.assertNotIn(b'private suffix', response.getvalue())

    def test_input_window_and_response_errors_are_distinct_without_text(self) -> None:
        def classify(params: dict, *, limit: int = 1000) -> dict:
            frame = {'id': 7, 'jsonrpc': '2.0', 'method': 'continuum.rank', 'params': params}
            source = BytesIO(json.dumps(frame).encode() + b'\n')
            response = BytesIO()
            serve(source, response, max_frame_bytes=1024, max_grams=limit)
            self.assertNotIn(b'private', response.getvalue())
            return json.loads(response.getvalue())['error']

        record = {'recordId': 'a', 'revision': 1, 'content': 'private red green blue yellow ' * 10}
        request = {'version': 1, 'query': 'red green blue yellow', 'topK': 1,
                   'corpus': [record], 'candidates': [{'recordId': 'a', 'revision': 1}]}
        self.assertEqual(classify({**request, 'topK': 0})['data']['reason'], 'invalid-input')
        self.assertEqual(classify(request, limit=1)['data']['reason'], 'window-budget')
        self.assertEqual(classify(request, limit=6)['data']['reason'], 'window-budget')
        self.assertEqual(classify(request)['data']['reason'], 'response-frame-budget')

    def test_large_index_uses_ordered_pages_only_for_opted_in_clients(self) -> None:
        params = {'version': 1, 'recordId': 'test', 'revision': 1,
                  'content': ''.join(chr(0x4e00 + n) for n in range(155))}

        def request(i, method, args):
            return json.dumps(dict(jsonrpc='2.0', id=i, method=method, params=args)).encode() + b'\n'

        legacy = request(1, 'continuum.indexDocument', params)
        source = BytesIO(legacy + request(2, 'continuum.indexDocument', dict(params, indexPages=True)) + b''.join(
            request(i + 2, 'continuum.indexPage', {'version': 1, 'page': i, 'stream': 2}) for i in range(1, 32)))
        output = BytesIO()
        serve(source, output, max_frame_bytes=65536, max_grams=2000)
        rows = output.getvalue().splitlines(keepends=True)
        self.assertEqual(json.loads(rows[0])['error']['data']['reason'], 'response-frame-budget')
        self.assertIn('result', json.loads(rows[1]))
        first = json.loads(rows[1])['result']
        count = first['pages']
        self.assertGreater(count, 1)
        self.assertLessEqual(sum(map(len, rows[1:1 + count])), 65536)
        self.assertLess(max(map(len, rows[1:1 + count])), 16384)
        postings = []
        for i, frame in enumerate(rows[1:1 + count]):
            page = json.loads(frame)['result']
            self.assertEqual(page['page'], i)
            for order, term, tf, spans in page['rows']:
                postings.append(dict(order=order, term=term, tf=tf,
                                     spans=[dict(start=a, end=b) for a, b in zip(spans[::2], spans[1::2])]))
        reference = BytesIO()
        serve(BytesIO(legacy), reference, max_frame_bytes=200000, max_grams=2000)
        self.assertEqual(postings, json.loads(reference.getvalue())['result']['postings'])
        self.assertIn('error', json.loads(rows[count + 1]))

    def test_refuses_an_overlong_frame_without_reading_a_full_line(self) -> None:
        source = BytesIO(b' ' * 4000 + b'\n')
        response = BytesIO()
        with self.assertRaisesRegex(ValueError, 'frame budget'):
            serve(source, response, max_frame_bytes=1024, max_grams=128)
        self.assertEqual(source.tell(), 1025)
        self.assertEqual(response.getvalue(), b'')
