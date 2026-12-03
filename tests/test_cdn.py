#!/usr/bin/env python3
"""Run with Docker Compose and Pillow. Only uses generated local images."""
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import base64
import hashlib
import http.client
import io
import json
from pathlib import Path
import os
import random
import struct
import subprocess
import threading
import tempfile
import time
import uuid


ROOT = Path(__file__).resolve().parent.parent
DID = 'did:plc:abcdefghijklmnopqrstuvwx'
FORMATS = {'webp': 'WEBP', 'jpg': 'JPEG', 'png': 'PNG', 'avif': 'AVIF'}


def raw_cid(data):
    binary = bytes.fromhex('01551220') + hashlib.sha256(data).digest()
    return 'b' + base64.b32encode(binary).decode().lower().rstrip('=')


def populate(directory):
    manifest = {}
    cids = {}

    def add(name, data, mode='', claimed=None):
        cid = claimed or raw_cid(data)
        (directory / name).write_bytes(data)
        manifest[cid] = {'file': name, 'mode': mode}
        cids[name] = cid

    for name, dimensions in [('small', (350, 263)), ('large', (4000, 3000)),
                             ('wide', (4000, 1916)), ('portrait', (1200, 1600)),
                             ('long', (9000, 400)), ('pixels', (5200, 5100)),
                             ('partial', (300, 200)), ('redirect', (100, 100))]:
        width, height = dimensions
        image = Image.new('RGB', dimensions, 'red')
        drawing = ImageDraw.Draw(image)
        drawing.rectangle((0, height // 6, width - 1, 5 * height // 6), fill='green')
        drawing.rectangle((width // 7, 0, 6 * width // 7, height - 1), fill='blue')
        drawing.rectangle((width // 7, height // 6, 6 * width // 7, 5 * height // 6), fill='green')
        data = io.BytesIO()
        image.save(data, format='PNG')
        add(name, data.getvalue(), name if name in ('partial', 'redirect') else '')
    for name, format in [('jpeg-input', 'JPEG'), ('webp-input', 'WEBP'), ('gif-input', 'GIF')]:
        data = io.BytesIO()
        Image.new('RGB', (75, 50), 'red').save(data, format=format)
        add(name, data.getvalue())
    data = io.BytesIO()
    Image.new('RGB', (400, 310), 'purple').save(data, format='PNG')
    add('slow', data.getvalue(), 'slow')
    data = io.BytesIO()
    size = (2300, 2100)
    Image.frombytes('RGB', size, random.Random(42).randbytes(size[0] * size[1] * 3)).save(
        data, format='JPEG', quality=92)
    assert data.tell() < 8 * 1024 * 1024
    add('noisy', data.getvalue())
    small = (directory / 'small').read_bytes()
    add('wrong-cid', small, claimed=raw_cid(b'not the returned data'))
    too_big = small + bytes(8 * 1024 * 1024)
    add('bytes', too_big)
    add('chunked-bytes', too_big + b'x', 'chunked')
    add('non-image', b'<svg xmlns="http://www.w3.org/2000/svg"/>')
    cids['missing'] = raw_cid(b'absent')
    (directory / 'manifest.json').write_text(json.dumps(manifest))
    return cids


def image_size(body, extension):
    if extension == 'avif':
        assert body[4:12] == b'ftypavif'
        offset = body.index(b'ispe')
        return struct.unpack_from('>II', body, offset + 8)
    with Image.open(io.BytesIO(body)) as img:
        assert img.format == FORMATS[extension]
        img.load()
        return img.size


def contract(compose, port, cids, fixtures):
    def source_requests():
        return int(compose('exec', '-T', 'fixture', 'node', '-e',
                           'fetch("http://localhost:3000/requests").then(r=>r.text()).then(console.log)',
                           capture_output=True).stdout)

    def request(path, method='GET', headers=None):
        connection = http.client.HTTPConnection('127.0.0.1', port, timeout=25)
        try:
            connection.request(method, path, headers=headers or {})
            response = connection.getresponse()
            return response.status, dict((k.lower(), v) for k, v in response.getheaders()), response.read()
        finally:
            connection.close()

    def url(preset, name='large', suffix=''):
        return f'/img/{preset}/plain/{DID}/{cids[name]}{suffix}'

    def assert_error(outcome, status, label):
        actual, headers, body = outcome
        assert (actual, body) == (status, b''), (label, actual, body[:100])
        assert 'content-type' not in headers, headers
        assert headers['cache-control'] == 'no-cache'
        assert headers['x-content-type-options'] == 'nosniff'
        assert headers.get('x-cache') != 'HIT'

    def error(path, status, method='GET'):
        assert_error(request(path, method), status, path)

    def image(path, size, ext, cache='MISS', *, method='GET', accept='*/*'):
        started = time.monotonic()
        status, headers, body = request(path, method, {'Accept': accept})
        elapsed = time.monotonic() - started
        assert status == 200, (path, status, headers)
        assert headers['content-type'] == f'image/{"jpeg" if ext == "jpg" else ext}', headers
        assert headers['x-cache'] == cache, (path, headers)
        assert headers['cache-control'] == 'public, max-age=300, s-maxage=1500'
        assert headers['x-content-type-options'] == 'nosniff'
        did_cid = path.split('?')[0].split('/')[-1].split('@')[0]
        disposition = 'attachment' if path.startswith('/img/download/') else 'inline'
        assert headers['content-disposition'] == f'{disposition}; filename="{did_cid}.{ext}"'
        if method == 'HEAD':
            assert not body and int(headers['content-length']) > 0
        else:
            assert image_size(body, ext) == size, path
        print(f'{cache} {method} {path.split("/")[2]} {ext} {len(body)} B {elapsed:.3f}s', flush=True)
        return body

    def resources():
        return compose('exec', '-T', 'imgproxy', 'sh', '-ec',
                       'awk "/^Vm(HWM|RSS):/" /proc/1/status; '
                       'cat /sys/fs/cgroup/cpu.stat /sys/fs/cgroup/memory.peak',
                       capture_output=True).stdout.strip()

    print('imgproxy before:\n' + resources(), flush=True)
    dimensions = {'avatar': (1000, 1000), 'avatar_thumbnail': (128, 128),
                  'banner': (3000, 1000), 'feed_thumbnail': (1000, 750),
                  'feed_fullsize': (4000, 3000), 'download': (4000, 3000)}
    for preset, size in dimensions.items():
        default = 'jpg' if preset == 'download' else 'webp'
        payloads = {default: image(url(preset), size, default, accept='image/jpeg')}
        for extension in FORMATS:
            outcome = image(url(preset, suffix='@' + extension), size, extension,
                            'HIT' if extension == default else 'MISS')
            if extension == default:
                assert outcome == payloads[default]
            payloads[extension] = outcome
        assert len({hashlib.sha256(data).digest() for data in payloads.values()}) == 4
        assert image(url(preset, suffix='@jpeg'), size, 'jpg', 'HIT') == payloads['jpg']
        assert image(url(preset).replace(':', '%3a') + '?unused=yes', size, default,
                     'HIT') == payloads[default]
        image(url(preset), size, default, 'HIT', method='HEAD')
        if preset == 'feed_thumbnail':
            avif = payloads['avif']
            brand_end = struct.unpack_from('>I', avif)[0]
            assert b'avif' in [avif[i:i + 4] for i in range(16, brand_end, 4)]
            alternate = avif[:8] + b'mif1' + avif[12:]
            manifest_path = fixtures / 'manifest.json'
            manifest = json.loads(manifest_path.read_text())
            for name, data in [('avif-input', avif), ('avif-compatible', alternate)]:
                cid = raw_cid(data)
                (fixtures / name).write_bytes(data)
                cids[name] = cid
                manifest[cid] = {'file': name, 'mode': ''}
            manifest_path.write_text(json.dumps(manifest))
            for sample in ['avif-input', 'avif-compatible']:
                image(url('feed_thumbnail', sample), size, 'webp')

    for preset, size in [('avatar', (1000, 1000)), ('banner', (3000, 1000))]:
        with Image.open(io.BytesIO(image(url(preset, 'small', '@png'), size, 'png'))) as cropped:
            # A centered crop removes the side bands for avatar and the
            # top/bottom bands for banner. Check pixels away from boundaries.
            points = [(size[0] // 2, size[1] // 20), (size[0] // 2, size[1] * 19 // 20)]
            expected = [(0, 0, 255)] * 2 if preset == 'avatar' else [(0, 128, 0)] * 2
            assert [cropped.getpixel(point)[:3] for point in points] == expected
    for sample, size in [('small', (350, 263)), ('wide', (1000, 479)), ('portrait', (750, 1000))]:
        image(url('feed_thumbnail', sample), size, 'webp')
    image(url('feed_fullsize', 'long'), (8192, 364), 'webp')
    image(url('download', 'long'), (8192, 364), 'jpg')

    good = url('feed_thumbnail')
    before = source_requests()
    for path in [good.replace(DID, 'invalid-did'), good.replace(':', '%253A'),
                 good.replace('/plain/', '//plain/'), good.replace('/plain/', '/plain/./'),
                 good.replace('/plain/', '/plain%2F'), good.replace('/img/', '/%69mg/'),
                 good.replace(DID, 'http:%2F%2Ffixture:3000'), good.replace(DID, '%40fixture'),
                 good + '@svg', good + '/extra', good.replace('feed_thumbnail', 'default'),
                 good.rsplit('/', 1)[0] + '/not-a-cid']:
        error(path, 400)
    error(good, 400, 'POST')
    error(good + '%00', 400)
    error(good + '?' + ('x' * 9000), 400)
    error(good, 400, 'TRACE')
    assert_error(request(good, headers={'X-Large': 'x' * 9000}), 400, 'oversized header')
    assert source_requests() == before
    for actor in ('did:plc:aaaaaaaaaaaaaaaaaaaaaaaa', 'did:web:unknown.example.test',
                  'did:web:unavailable.example.test'):
        status = 503 if 'unavailable' in actor else 404
        error(good.replace(DID, actor), status)
        error(good.replace(DID, actor), status)
    assert source_requests() == before
    web = good.replace(DID, 'did:web:known.example.test')
    image(web, (1000, 750), 'webp')
    image(web.replace(':', '%3A'), (1000, 750), 'webp', 'HIT')
    for sample in ['jpeg-input', 'webp-input', 'gif-input']:
        image(url('feed_thumbnail', sample), (75, 50), 'webp')
    noisy = url('feed_fullsize', 'noisy', '@png')
    for _ in range(2):
        assert len(image(noisy, (2300, 2100), 'png')) > 8_000_000
    for sample in ['missing', 'bytes', 'chunked-bytes', 'pixels', 'non-image', 'wrong-cid', 'redirect']:
        expected = 404 if sample == 'missing' else 400
        before = source_requests()
        error(url('feed_thumbnail', sample), expected)
        error(url('feed_thumbnail', sample), expected)
        assert source_requests() == before + 2
    error(url('feed_thumbnail', 'partial'), 400)
    image(url('feed_thumbnail', 'partial'), (300, 200), 'webp')
    image(url('feed_thumbnail', 'partial'), (300, 200), 'webp', 'HIT')

    paths = [url(preset, 'slow', '@' + extension)
             for preset in dimensions for extension in FORMATS]

    def burst(paths, clients):
        start = threading.Barrier(len(paths))

        def simultaneous(index):
            headers = {'X-Forwarded-For': clients(index)}
            start.wait(timeout=10)
            return request(paths[index], headers=headers)

        with ThreadPoolExecutor(max_workers=len(paths)) as pool:
            return list(pool.map(simultaneous, range(len(paths))))

    scenarios = [
        ('one-client', paths, lambda _: '192.0.2.1'),
        ('transform-queue', [p.replace(DID, 'did:web:known.example.test') for p in paths],
         lambda i: f'192.0.2.{i + 10}'),
        ('global-rate', [good] * 150, lambda i: f'198.51.100.{i + 1}'),
    ]
    for label, targets, clients in scenarios:
        outcomes = burst(targets, clients)
        counts = Counter(result[0] for result in outcomes)
        print(f'load {label}: {dict(counts)}', flush=True)
        assert counts[200] and (counts[429] or counts[503]), counts
        for result in outcomes:
            if result[0] != 200:
                assert result[0] in (429, 503)
                assert_error(result, result[0], label)
        time.sleep(1)
    single_client = Counter()
    for _ in range(48):
        result = request(good, headers={'X-Forwarded-For': '192.0.2.250'})
        single_client[result[0]] += 1
        if result[0] != 200:
            assert_error(result, 429, 'client-rate')
    print(f'load client-rate: {dict(single_client)}', flush=True)
    assert single_client[200] and single_client[429]
    time.sleep(1)
    logs = compose('logs', '--no-color', 'cdn', capture_output=True).stdout
    assert 'by zone "images_client_connections"' in logs
    assert 'by zone "images_per_client"' in logs
    assert 'by zone "images_total_rate"' in logs
    processing_logs = compose('logs', '--no-color', 'imgproxy', capture_output=True).stdout
    assert 'status=429' in processing_logs or 'status=503' in processing_logs
    assert image(good, (1000, 750), 'webp', 'HIT')

    print('imgproxy after:\n' + resources(), flush=True)
    stats = subprocess.check_output(
        ['docker', 'stats', '--no-stream', '--format', '{{.Name}} {{.CPUPerc}} {{.MemUsage}}',
         *compose('ps', '-q', capture_output=True).stdout.split()], text=True)
    print(stats, end='')


def main():
    # Pillow is only required when running the integration test directly.
    global Image, ImageDraw
    from PIL import Image, ImageDraw

    with tempfile.TemporaryDirectory(prefix='sunaba-cdn-fixtures-') as tmp:
        fixtures = Path(tmp)
        fixtures.chmod(0o755)
        cids = populate(fixtures)
        project = os.environ.get('CDN_TEST_PROJECT', 'sunaba-staging-cdn-contract-' + uuid.uuid4().hex[:8])
        assert project.startswith('sunaba-staging-cdn-contract-')
        command = ['docker', 'compose', '-p', project, '-f', 'compose.cdn.yaml',
                   '-f', 'tests/compose.cdn.yaml']
        env = dict(os.environ, CDN_TEST_FIXTURES=tmp, CDN_CACHE_GENERATION='test')

        def compose(*args, **kwargs):
            return subprocess.run([*command, *args], cwd=ROOT, env=env, check=True, text=True, **kwargs)

        try:
            compose('up', '-d', '--wait', '--wait-timeout', '60')
            endpoint = compose('port', 'cdn', '8080', capture_output=True).stdout.strip()
            contract(compose, int(endpoint.rsplit(':', 1)[-1]), cids, fixtures)
        except Exception:
            compose('logs', '--tail', '50')
            raise
        finally:
            # This is a disposable fixture project with its own cache volume.
            compose('down', '-v')


if __name__ == '__main__':
    main()
