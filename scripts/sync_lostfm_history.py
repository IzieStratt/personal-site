#!/usr/bin/env python3
"""Copy the owner's music-stalker plays to a dedicated lostfm inbox. Dry run by default."""
import argparse
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener


TARGET = 'https://vs.izie.top/lostfm/1/submit-listens'
SPOTIFY_URL = re.compile(r'https://open\.spotify\.com/track/[A-Za-z0-9]+\Z')
TOKEN = re.compile(r'lfm_[A-Za-z0-9_-]{32}\Z')
TRIM = '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'
CONTROLS = dict.fromkeys([*range(32), 127])
PREFIX = b'{"listen_type":"import","payload":['
SUFFIX = b']}'
MAX_BODY = 1_000_000
MAX_BATCH = 1000
INBOX_LIMIT = 200_000


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def clean(value):
    # Match the Worker's text normalization and UTF-16 field limit.
    raw = (value if isinstance(value, str) else '').translate(CONTROLS).strip(TRIM)
    return raw.encode('utf-16-le')[:1024].decode('utf-16-le', errors='ignore')


def source_rows(db):
    cols = {c[1] for c in db.execute('PRAGMA table_info(listens)')}
    names = 'artist_names' if 'artist_names' in cols else 'NULL'
    return db.execute(f'SELECT played_at, started_at, name, artist, album, url, {names} FROM listens ORDER BY started_at, played_at')


def export_rows(db):
    rows = []
    seen = set()
    for played_at, ts, track, artist, album, url, names in source_rows(db):
        track, artist, album = map(clean, (track, artist, album))
        if not played_at or type(ts) is not int or not 10**9 < ts < 10**10 or not track or not artist:
            raise ValueError('The source contains a listen outside the API format; no data sent.')
        # The standard inbox deduplicates by (token, timestamp, title). Don't silently
        # accept a lossy backfill if the source has exact collisions under that key.
        if (ts, track) in seen:
            raise ValueError('The source contains two listens with the same second and title; no data sent.')
        seen.add((ts, track))
        metadata = {'artist_name': artist, 'track_name': track}
        info = {}
        if album:
            metadata['release_name'] = album
        if isinstance(url, str) and SPOTIFY_URL.fullmatch(url):
            info['spotify_id'] = url
        if names:
            parts = json.loads(names)
            if isinstance(parts, list):
                parts = [part for part in map(clean, parts[:20]) if part]
                if parts:
                    info['artist_names'] = parts
        if info:
            metadata['additional_info'] = info
        rows.append((played_at, {'listened_at': ts, 'track_metadata': metadata}))
        if len(rows) > INBOX_LIMIT:
            raise ValueError('The source exceeds the inbox storage limit; no data sent.')
    return rows


def upload(body, token):
    req = Request(TARGET, data=body, method='POST', headers={
        'Authorization': f'Token {token}', 'Content-Type': 'application/json',
        'User-Agent': 'lostfm-history-sync/1.0',
    })
    try:
        with build_opener(NoRedirect()).open(req, timeout=30) as r:
            reply = json.loads(r.read(4096))
            if r.status != 200 or reply != {'status': 'ok'}:
                raise ValueError('Unexpected lostfm acknowledgement.')
    except HTTPError as exc:
        raise ValueError(f'Lostfm returned HTTP {exc.code}; this batch was not marked sent.') from None
    except URLError:
        raise ValueError('Lostfm connection failed; this batch was not marked sent.') from None


def sync(rows, state, token, send=upload):
    fingerprint = hashlib.sha256(token.encode()).hexdigest()
    state.execute('CREATE TABLE IF NOT EXISTS destination (token_hash TEXT NOT NULL)')
    state.execute('CREATE TABLE IF NOT EXISTS sent (played_at TEXT PRIMARY KEY)')
    existing = state.execute('SELECT token_hash FROM destination').fetchone()
    if existing and existing != (fingerprint,):
        raise ValueError('This checkpoint belongs to another inbox. Use a separate state file.')
    if not existing:
        state.execute('INSERT INTO destination VALUES (?)', (fingerprint,))
        state.commit()
    sent = {r[0] for r in state.execute('SELECT played_at FROM sent')}
    serialized = ((key, json.dumps(row, ensure_ascii=False, separators=(',', ':')).encode())
                  for key, row in rows if key not in sent)
    batch, size, uploaded = [], len(PREFIX) + len(SUFFIX), 0

    def flush():
        send(PREFIX + b','.join(row for _, row in batch) + SUFFIX, token)
        state.executemany('INSERT INTO sent VALUES (?)', [(key,) for key, _ in batch])
        state.commit()
        return len(batch)

    for key, row in serialized:
        if batch and (len(batch) >= MAX_BATCH or size + len(row) + 1 > MAX_BODY):
            uploaded += flush()
            batch, size = [], len(PREFIX) + len(SUFFIX)
        size += len(row) + bool(batch)
        batch.append((key, row))
    if batch:
        uploaded += flush()
    return uploaded


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('db', type=Path, help='path to the owner music-stalker listens.db')
    p.add_argument('--send', action='store_true', help='send the rows to the dedicated owner inbox')
    p.add_argument('--state', type=Path, help='private SQLite checkpoint for the destination inbox')
    args = p.parse_args()
    try:
        with closing(sqlite3.connect(args.db.resolve().as_uri() + '?mode=ro', uri=True)) as db:
            rows = export_rows(db)
        if not args.send:
            print(f'Dry run: {len(rows)} eligible listens, {sum("artist_names" in r["track_metadata"].get("additional_info", {}) for _, r in rows)} with structured artists. Nothing sent.')
            return
        token = os.environ.get('LOSTFM_EXPORT_TOKEN', '')
        if not args.state or not TOKEN.fullmatch(token):
            raise ValueError('--send needs --state and the dedicated inbox token in LOSTFM_EXPORT_TOKEN.')
        if args.state.resolve() == args.db.resolve():
            raise ValueError('The checkpoint and source database must be different files.')
        os.umask(0o077)
        # Hold one separate lock while committing the checkpoint after each successful batch.
        import fcntl
        with open(str(args.state.resolve()) + '.lock', 'a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with closing(sqlite3.connect(args.state)) as state:
                uploaded = sync(rows, state, token)
        print(f'Sent {uploaded} new listens; {len(rows)} current source rows.')
    except (OSError, ValueError, sqlite3.Error) as exc:
        # SQLite and malformed JSON errors may include source data. Don't send that to logs.
        reason = str(exc) if type(exc) is ValueError else 'Could not read the database, acquire the lock, or sync.'
        sys.exit(reason)


if __name__ == '__main__':
    main()
