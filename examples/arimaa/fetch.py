#!/usr/bin/env python3
"""Build a private, reproducible moves-only cache. No archive member is extracted to disk."""
import argparse
import json
import os
import shutil
import tarfile
import tempfile
import time
from collections import Counter
from hashlib import sha256
from io import BytesIO
from pathlib import Path
from typing import TypedDict
from urllib.error import HTTPError, URLError
from urllib.request import urlopen

SOURCE = 'https://arimaa.com/arimaa/download/gameData/'
REFERENCE = 'https://raw.githubusercontent.com/Janzert/howdah-game-database/1faa20fd9582193ec74694cce80cf231f7fbb02c/seen.txt'
REFERENCE_SHA = '37f5050673581387c4d9c0c40aeedf5dc1f2caf5794eff6298fd0a8138d678d6'
PERIODS = [str(y) for y in range(2002, 2006)] + [
    f'{year}{month:02d}' for year in range(2006, 2027) for month in range(1, 13)]
FIELDS = [b'id', b'endts', b'result', b'termination', b'corrupt', b'movelist']


class Source(TypedDict):
    url: str
    bytes: int
    rows: int
    sha256: str
    movesSha256: str


def download(url: str) -> bytes:
    if url != REFERENCE and not url.startswith(SOURCE):
        raise ValueError('unexpected archive URL')
    for attempt in range(3):
        try:
            with urlopen(url, timeout=60) as response:  # noqa: S310 - fixed HTTPS sources only
                data = bytes(response.read(64 * 1024**2 + 1))
                if len(data) > 64 * 1024**2:
                    raise ValueError('download exceeds 64 MiB')
                return data
        except (URLError, TimeoutError) as error:
            if attempt == 2 or (isinstance(error, HTTPError) and error.code < 500):
                raise
            time.sleep(2 ** attempt)
    raise OSError("download failed")


def project(source, output):
    columns = source.readline().rstrip(b'\r\n').lower().split(b'\t')
    if any(columns.count(name) != 1 for name in FIELDS):
        raise ValueError('missing or duplicate archive column')
    indices = [columns.index(key) for key in FIELDS]
    output.write(b'\t'.join(FIELDS) + b'\n')
    count = 0
    for row in source:
        parts = row.rstrip(b'\r\n').split(b'\t')
        count += 1
        if len(parts) != len(columns):
            # Quarantine the row by number. Do not guess shifted fields or keep chat.
            output.write(b'\t\t\t\tmalformed\t\n')
            continue
        output.write(b'\t'.join(parts[i] for i in indices) + b'\n')
    if count == 0:
        raise ValueError('empty period')
    return count


def cache_period(root: Path, period: str, read=download) -> Source:
    dest = root / period
    name = f'allgames{period}'
    url = SOURCE + name + '.tgz'
    if dest.exists():
        try:
            meta: Source = json.loads((dest / 'source.json').read_text())
        except json.JSONDecodeError as error:
            raise ValueError('invalid cache metadata') from error
        data = (dest / 'moves.tsv').read_bytes()
        if meta['url'] != url or sha256(data).hexdigest() != meta['movesSha256'] or data.count(b'\n') != meta['rows'] + 1:
            raise ValueError('cache mismatch; preserve this snapshot and use a fresh directory')
        return meta
    payload = read(url)
    tmp = Path(tempfile.mkdtemp(dir=root, prefix='.partial-'))
    try:
        with tarfile.open(fileobj=BytesIO(payload), mode='r:gz') as archive:
            member = archive.next()
            if not member or not member.isfile() or member.name != name + '.txt' or member.size > 384 * 1024**2:
                raise ValueError('unexpected archive contents')
            content = archive.extractfile(member)
            if content is None:
                raise ValueError('missing text member')
            with content as source, (tmp / 'moves.tsv').open('xb') as output:
                rows = project(source, output)
            if archive.next() is not None:
                raise ValueError('expected one member')
        meta = {'url': url, 'bytes': len(payload), 'rows': rows, 'sha256': sha256(payload).hexdigest(),
                'movesSha256': sha256((tmp / 'moves.tsv').read_bytes()).hexdigest()}
        (tmp / 'source.json').write_text(json.dumps(meta, indent=2) + '\n')
        tmp.rename(dest)
        return meta
    finally:
        if tmp.exists():
            shutil.rmtree(tmp)


def reference(root: Path):
    path = root / 'seen.txt'
    data = path.read_bytes() if path.exists() else download(REFERENCE)
    if sha256(data).hexdigest() != REFERENCE_SHA:
        raise ValueError('reference ID digest mismatch')
    ids = {line for line in data.splitlines() if line.isdigit()}
    if len(ids) != 426703:
        raise ValueError('wrong reference ID count')
    if not path.exists():
        path.write_bytes(data)
    return ids


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('directory', type=Path)
    parser.add_argument('periods', nargs='*', help='e.g. 2002 202606, or all')
    args = parser.parse_args()
    periods = PERIODS if args.periods == ['all'] else list(dict.fromkeys(args.periods))
    if not periods or any(p not in PERIODS for p in periods):
        parser.error('specify all, a year 2002–2005 or a month 200601–202612')
    os.umask(0o077)
    root = args.directory
    root.mkdir(parents=True, exist_ok=True)
    target = reference(root)
    counts = Counter()
    errors = []
    total = 0
    for period in periods:
        try:
            if not (root / period).exists():
                time.sleep(0.35)
            meta = cache_period(root, period)
            with (root / period / 'moves.tsv').open('rb') as stream:
                next(stream)
                counts.update(line.partition(b'\t')[0] for line in stream)
            total += meta['rows']
            print(period, meta['rows'], total, flush=True)
        except (OSError, tarfile.TarError, ValueError, KeyError) as error:
            print(period, str(error), flush=True)
            errors.append(period)
    invalid = sum(counts.pop(k) for k in list(counts) if not k.isdigit())
    print(json.dumps({'rows': total, 'reference': len(target), 'matched': len(target.intersection(counts)),
                      'missing': len(target.difference(counts)), 'additional': len(counts.keys() - target),
                      'duplicateRows': sum(counts.values()) - len(counts), 'invalidIds': invalid, 'failedPeriods': errors}))
    if errors:
        raise SystemExit(1)


if __name__ == '__main__':
    main()
