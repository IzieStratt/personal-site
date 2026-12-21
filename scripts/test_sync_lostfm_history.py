"""Run with python3 -m unittest discover -s scripts -p test_sync_lostfm_history.py."""
from contextlib import closing
from pathlib import Path
import json
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

import sync_lostfm_history as bridge


class HistorySyncTest(unittest.TestCase):
    def setUp(self):
        self.source = sqlite3.connect(':memory:')
        self.addCleanup(self.source.close)
        self.state = sqlite3.connect(':memory:')
        self.addCleanup(self.state.close)
        self.source.execute('CREATE TABLE listens (played_at TEXT, started_at INTEGER, name TEXT, artist TEXT, album TEXT, url TEXT)')
        self.token = 'lfm_' + 'a' * 32

    def add(self, n, ts=None, track=None):
        self.source.execute('INSERT INTO listens VALUES (?, ?, ?, ?, ?, ?)', (
            f'opaque-key-{n}', 1790000000 + n if ts is None else ts, track or f'Track {n}',
            'Tyler, The Creator, Guest', 'Album', 'https://open.spotify.com/track/x',
        ))

    def test_extracts_only_approved_fields_does_not_split_display_name(self):
        self.add(1)
        self.assertEqual(bridge.export_rows(self.source)[0][1], {'listened_at': 1790000001, 'track_metadata': {
            'artist_name': 'Tyler, The Creator, Guest', 'track_name': 'Track 1', 'release_name': 'Album',
            'additional_info': {'spotify_id': 'https://open.spotify.com/track/x'},
        }})
        self.source.execute('ALTER TABLE listens ADD COLUMN artist_names TEXT')
        self.source.execute('UPDATE listens SET artist_names = ?', (json.dumps(['Tyler, The Creator', 'Guest']),))
        result = bridge.export_rows(self.source)[0][1]
        self.assertEqual(result['track_metadata']['additional_info']['artist_names'], ['Tyler, The Creator', 'Guest'])

    def test_counts_batches_retry_and_backdated_new_plays(self):
        for i in range(1001):
            self.add(i)
        sizes = []

        def send(body, token):
            self.assertEqual(token, self.token)
            self.assertLessEqual(len(body), bridge.MAX_BODY)
            sizes.append(len(json.loads(body)['payload']))
            if len(sizes) == 2:
                raise ValueError('simulated failure after first batch was accepted')

        with self.assertRaisesRegex(ValueError, 'simulated failure'):
            bridge.sync(bridge.export_rows(self.source), self.state, self.token, send)
        self.add(5000, ts=1700000000)
        rows = bridge.export_rows(self.source)
        self.assertEqual(bridge.sync(rows, self.state, self.token, send), 2)
        self.assertEqual(bridge.sync(rows, self.state, self.token, send), 0)
        self.assertEqual(sizes, [1000, 1, 2])
        with self.assertRaisesRegex(ValueError, 'another inbox'):
            bridge.sync(rows, self.state, 'lfm_' + 'b' * 32, send)

    def test_invalid_or_colliding_listen_stops_export(self):
        self.add(1, ts=1790000000, track='Song')
        self.add(2, ts=1790000000, track=' Song ')
        with self.assertRaisesRegex(ValueError, 'same second and title'):
            bridge.export_rows(self.source)

    def test_cli_defaults_to_dry_run(self):
        self.add(3)
        self.source.commit()
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'source.db'
            with closing(sqlite3.connect(path)) as db:
                self.source.backup(db)
            with patch('sys.argv', ['sync', str(path)]), patch('builtins.print') as output, patch.object(bridge, 'upload') as send:
                bridge.main()
                send.assert_not_called()
                self.assertIn('Dry run: 1 eligible listens', output.call_args.args[0])
            self.assertEqual([p.name for p in Path(tmp).iterdir()], ['source.db'])


if __name__ == '__main__':
    unittest.main()
