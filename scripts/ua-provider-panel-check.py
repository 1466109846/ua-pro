"""Run Magpie's real Go web panel in a disposable portable installation.

No host.js RPC shim is involved. The source EXE is copied before execution;
only this run's processes and scratch directory are cleaned up.
Run with python -I. Requires an existing Magpie EXE, Bun, Python Playwright
and Chromium; no dependencies or vendor services are downloaded.
"""
import argparse
import contextlib
import ctypes
import hashlib
import http.cookiejar
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile

sys.dont_write_bytecode = True
if hasattr(sys.stdout, 'reconfigure'):
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
if hasattr(sys.stderr, 'reconfigure'):
    sys.stderr.reconfigure(encoding='utf-8', errors='replace')
ROOT = Path(__file__).resolve().parents[1]
SCRATCH = ROOT / 'runtime' / 'scratch'
DEFAULT_EXE = Path(r'F:\work\MCP\magpie-windows-amd64.exe')
DEFAULT_BUN = Path(r'D:\Program\node\node_global\node_modules\bun\bin\bun.exe')
DEFAULT_CHROMIUM = Path(r'C:\Users\11032\AppData\Local\ms-playwright\chromium-1248\chrome-win64\chrome.exe')


def checked_task(path):
    path = Path(path).resolve()
    if path.parent != SCRATCH.resolve() or not path.name.startswith('ua-provider-panel-'):
        raise ValueError('A dedicated ua-provider-panel-* directory directly inside runtime/scratch is required')
    for parent in (SCRATCH, path):
        if parent.exists() and (parent.is_symlink() or parent.is_junction()):
            raise ValueError('Scratch must not be a symlink or junction')
    return path


def clean_env(task, inherited=None):
    task = checked_task(task)
    inherited = os.environ if inherited is None else inherited
    system_names = {'path', 'systemroot', 'windir', 'comspec', 'pathext', 'systemdrive',
                    'processor_architecture', 'processor_identifier', 'number_of_processors'}
    env = {key: value for key, value in inherited.items() if key.lower() in system_names}
    home = task / 'home'
    paths = {'HOME': home, 'USERPROFILE': home, 'APPDATA': home / 'AppData' / 'Roaming',
             'LOCALAPPDATA': home / 'AppData' / 'Local', 'TMP': task / 'temp', 'TEMP': task / 'temp',
             'TMPDIR': task / 'temp', 'XDG_CONFIG_HOME': home / '.config',
             'XDG_CACHE_HOME': home / '.cache', 'XDG_DATA_HOME': home / '.local' / 'share',
             'XDG_STATE_HOME': home / '.local' / 'state', 'XDG_RUNTIME_DIR': task / 'ipc',
             'BUN_RUNTIME_TRANSPILER_CACHE_PATH': task / 'bun-cache', 'BUN_INSTALL_CACHE_DIR': task / 'bun-install-cache',
             'npm_config_cache': task / 'npm-cache', 'MAGPIE_BIN_DIR': task / 'bin',
             'CLAUDE_CONFIG_DIR': home / '.claude', 'CODEX_HOME': home / '.codex'}
    env.update({key: str(value) for key, value in paths.items()})
    env.update(MAGPIE_NO_ACCOUNTS='1', MAGPIE_NO_STATS='1', DO_NOT_TRACK='1',
               MAGPIE_NO_WSL='1', MAGPIE_THEME='light', NO_COLOR='1', PYTHONDONTWRITEBYTECODE='1',
               NO_PROXY='127.0.0.1,::1', no_proxy='127.0.0.1,::1')
    return env


def allowed_url(url, ports):
    parsed = urllib.parse.urlsplit(url)
    try:
        return (parsed.scheme in ('http', 'https', 'ws', 'wss') and parsed.hostname in ('127.0.0.1', '::1')
                and parsed.port in ports and not parsed.username and not parsed.password)
    except ValueError:
        return False


def marker_slot(provider, connection_id):
    digest = hashlib.sha256(json.dumps(connection_id, separators=(',', ':')).encode()).hexdigest()[:20]
    return f'{provider}#{digest}'


def seed_data(base_url):
    template = {'schemaVersion': 1, 'id': 'custom.panel-web', 'name': 'Panel Web template',
                'revision': 1, 'kind': 'custom',
                'protocols': ['anthropic', 'responses', 'chat-completions', 'gemini'],
                'operations': ['messages', 'count_tokens', 'responses', 'chat/completions',
                               'generateContent', 'streamGenerateContent', 'countTokens'],
                'identity': {'detector': 'none', 'mode': 'preserve', 'session': 'preserve'},
                'headers': [{'name': 'x-panel-template', 'action': 'set', 'value': 'custom-v1'}]}
    connections = []
    auth = {}
    for site, protocol, model in (('Gemini', 'gemini', 'gemini-panel-fixture'),
                                  ('fgg', 'responses', 'gpt-fgg-panel-fixture')):
        item = {'id': f'panel-legacy-{site}', 'name': site, 'enabled': True, 'revision': 1,
                'siteId': site, 'independent': True, 'baseURL': base_url + '/' + site,
                'protocol': protocol, 'models': [model],
                'auth': {'source': 'stored', 'mode': 'api-key', 'key': 'dummy-panel-' + site},
                'binding': {'mode': 'passthrough'}, 'modelBindings': {}}
        connections.append(item)
        provider = 'ua-pro-' + site
        auth[marker_slot(provider, item['id'])] = {
            'type': 'api', 'key': 'ua-pro:connection:' + item['id'], 'accountId': site,
            'metadata': {'uaConnectionId': item['id'], 'baseURL': item['baseURL']}}
    return {'schemaVersion': 1, 'generation': 1, 'templates': [template], 'connections': connections}, auth


def dump(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')


def sha256(path):
    with open(path, 'rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def free_port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


class LoopbackServices:
    def __init__(self):
        self.requests = []
        self.denied = []
        self.servers = []
        self.threads = []

    def start(self):
        owner = self

        class Mock(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                self.answer()

            def do_POST(self):
                self.answer()

            def answer(self):
                body = self.rfile.read(int(self.headers.get('content-length', '0'))).decode('utf-8')
                owner.requests.append({'method': self.command, 'path': self.path,
                                       'headers': {key.lower(): value for key, value in self.headers.items()}, 'body': body})
                route = urllib.parse.urlsplit(self.path).path
                if route.endswith('/models') and not route.endswith(':generateContent'):
                    value = {'object': 'list', 'data': [{'id': 'gpt-panel-native', 'name': 'Panel native'},
                                                       {'id': 'gpt-fgg-panel-fixture'}, {'id': 'gemini-panel-fixture'}],
                             'models': [{'name': 'models/gemini-panel-fixture',
                                         'supportedGenerationMethods': ['generateContent']}]}
                elif route.endswith('/api/usage/token/'):
                    value = {'code': True, 'data': {'total_granted': 500000, 'total_used': 0,
                                                   'total_available': 500000, 'unlimited_quota': False,
                                                   'expires_at': 0}}
                elif route.endswith('/api/status'):
                    value = {'success': True, 'data': {'quota_per_unit': 500000, 'checkin_enabled': False}}
                elif route.endswith('/api/user/self'):
                    value = {'success': True, 'data': {'id': 7, 'quota': 500000, 'used_quota': 0}}
                elif route.endswith('/responses'):
                    model = json.loads(body or '{}').get('model', 'gpt-panel-native')
                    value = {'id': 'resp-panel', 'object': 'response', 'status': 'completed',
                             'created_at': int(time.time()), 'model': model,
                             'output': [{'type': 'message', 'id': 'msg-panel', 'role': 'assistant',
                                         'status': 'completed', 'content': [{'type': 'output_text',
                                                                           'text': 'OK', 'annotations': []}]}],
                             'usage': {'input_tokens': 1, 'output_tokens': 1, 'total_tokens': 2}}
                elif route.endswith('/messages'):
                    value = {'id': 'msg-panel', 'type': 'message', 'role': 'assistant',
                             'model': 'claude-panel-native', 'content': [{'type': 'text', 'text': 'OK'}],
                             'stop_reason': 'end_turn', 'usage': {'input_tokens': 1, 'output_tokens': 1}}
                elif route.endswith('/chat/completions'):
                    value = {'id': 'chat-panel', 'object': 'chat.completion', 'created': int(time.time()),
                             'model': 'gpt-panel-native', 'choices': [{'index': 0,
                                 'message': {'role': 'assistant', 'content': 'OK'}, 'finish_reason': 'stop'}],
                             'usage': {'prompt_tokens': 1, 'completion_tokens': 1, 'total_tokens': 2}}
                elif route.endswith(':generateContent'):
                    value = {'candidates': [{'content': {'role': 'model', 'parts': [{'text': 'OK'}]},
                                               'finishReason': 'STOP'}],
                             'usageMetadata': {'promptTokenCount': 1, 'candidatesTokenCount': 1}}
                else:
                    self.send_response(404)
                    self.end_headers()
                    self.wfile.write(b'{}')
                    return
                raw = json.dumps(value).encode()
                self.send_response(200)
                self.send_header('content-type', 'application/json')
                self.send_header('content-length', str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        class Deny(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_CONNECT(self):
                self.reject()

            def do_GET(self):
                self.reject()

            def do_POST(self):
                self.reject()

            def reject(self):
                owner.denied.append({'method': self.command, 'target': self.path})
                self.send_response(403)
                self.send_header('content-length', '0')
                self.end_headers()

        for handler in (Mock, Deny):
            server = ThreadingHTTPServer(('127.0.0.1', 0), handler)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            self.servers.append(server)
            self.threads.append(thread)
        self.mock_port, self.deny_port = (server.server_port for server in self.servers)
        self.base_url = f'http://127.0.0.1:{self.mock_port}'
        self.proxy_url = f'http://127.0.0.1:{self.deny_port}'
        return self

    def close(self):
        for server in self.servers:
            server.shutdown()
            server.server_close()
        for thread in self.threads:
            thread.join(timeout=5)


class OwnJob:
    """Windows kill-on-close job; never enumerates/kills another Magpie."""
    def __init__(self):
        self.handle = None
        if os.name != 'nt':
            return
        from ctypes import wintypes
        self.kernel = ctypes.WinDLL('kernel32', use_last_error=True)
        self.kernel.CreateJobObjectW.restype = wintypes.HANDLE
        self.kernel.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
        self.kernel.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
        self.kernel.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        self.kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        self.handle = self.kernel.CreateJobObjectW(None, None)
        if not self.handle:
            raise ctypes.WinError(ctypes.get_last_error())
        # JOBOBJECT_EXTENDED_LIMIT_INFORMATION, native 64-bit layout.
        limits = ctypes.create_string_buffer(144)
        ctypes.c_uint32.from_buffer(limits, 16).value = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not self.kernel.SetInformationJobObject(self.handle, 9, limits, len(limits)):
            self.close()
            raise ctypes.WinError(ctypes.get_last_error())

    def assign(self, child):
        if self.handle and not self.kernel.AssignProcessToJobObject(self.handle, int(child._handle)):
            child.terminate()
            child.wait(timeout=10)
            raise ctypes.WinError(ctypes.get_last_error())

    def close(self):
        if self.handle:
            self.kernel.CloseHandle(self.handle)
            self.handle = None


class RealPanel:
    def __init__(self, task, args, services):
        self.task = checked_task(task)
        self.args = args
        self.services = services
        self.app = self.task / 'portable'
        self.data = self.app / 'data'
        self.env = clean_env(task)
        self.web_port, self.gateway_port = free_port(), free_port()
        self.origin = f'http://127.0.0.1:{self.web_port}'
        self.key = 'dummy-panel-web-key-' + task.name[-6:]
        self.ports = {self.web_port, self.gateway_port, services.mock_port, services.deny_port}
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}),
            urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
        self.child = None
        self.job = None
        self.log = None
        self.browser = None
        self.context = None
        self.browser_blocked = []
        self.page_errors = []

    def prepare(self):
        for key in ('HOME', 'APPDATA', 'LOCALAPPDATA', 'TMP', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME',
                    'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR', 'BUN_RUNTIME_TRANSPILER_CACHE_PATH',
                    'BUN_INSTALL_CACHE_DIR', 'npm_config_cache', 'MAGPIE_BIN_DIR', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME'):
            Path(self.env[key]).mkdir(parents=True, exist_ok=True)
        self.data.mkdir(parents=True)
        (self.app / '.portable').write_text('', encoding='utf-8')
        self.exe = self.app / 'magpie-panel-test.exe'
        self.bun = self.app / 'bun-panel-test.exe'
        self.original_hash = sha256(self.args.exe)
        shutil.copyfile(self.args.exe, self.exe)
        shutil.copyfile(self.args.bun, self.bun)
        assert sha256(self.exe) == self.original_hash
        self.env['PATH'] = str(self.app) + os.pathsep + str(Path(self.env.get('SystemRoot', 'C:/Windows')) / 'System32')
        self.env.update(MAGPIE_BUN=str(self.bun), MAGPIE_ADDR=f'127.0.0.1:{self.gateway_port}',
                        MAGPIE_WEB_KEY=self.key, MAGPIE_STATS_HOST=self.services.base_url)
        for key in ('HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'):
            self.env[key] = self.services.proxy_url
        settings = {'lang': 'zh', 'theme': 'light', 'noAutoUpdate': True, 'noAutoDownload': True,
                    'noAccountDiscovery': True, 'noWSLAgents': True, 'noStats': True, 'noUsageStats': True,
                    'quotaReads': 'asked', 'gatewayMode': 'on', 'proxy': self.services.proxy_url,
                    'port': self.gateway_port, 'lan': False}
        # Windows' active built-ins read files under USERPROFILE/APPDATA/CODEX_HOME.
        # Claude/Codex keychains are macOS-only; Copilot's secret reader has no
        # Windows branch. WSL probing is disabled. This opt-in is necessary because
        # MAGPIE_NO_ACCOUNTS also hides the isolated plugin's own accounts.
        if self.args.fixture_accounts:
            assert os.name == 'nt', 'Account discovery was reviewed for Windows only'
            for name in ('HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME'):
                assert Path(self.env[name]).resolve().is_relative_to(self.task)
            self.env['MAGPIE_NO_ACCOUNTS'] = '0'
            settings['noAccountDiscovery'] = False
        dump(self.data / 'settings.json', settings)
        dump(self.data / 'cache' / 'models.json', {'panel-fixture': {'name': 'Local fixture',
             'models': {'gpt-panel-native': {'id': 'gpt-panel-native', 'name': 'Panel native',
                 'limit': {'context': 8192, 'output': 2048}}}}})
        state, auth = seed_data(self.services.base_url)
        dump(self.data / 'ua-pro' / 'ua-pro.json', state)
        dump(self.data / 'plugin-auth.json', auth)
        spec = self.args.plugin_dir.resolve()
        if self.args.scenario in ('upgrade', 'all'):
            archive_folder = self.task / 'legacy-archive'
            extracted = self.task / 'legacy-plugin'
            archive_folder.mkdir()
            extracted.mkdir()
            archive = archive_folder / self.args.legacy_zip.name
            shutil.copyfile(self.args.legacy_zip, archive)
            expected = '355b24f867c6a133c34504c596c0d52208aa31f543eed025474990e13eb1694a'
            assert sha256(archive) == expected, 'Legacy release archive checksum mismatch'
            with zipfile.ZipFile(archive) as package:
                for entry in package.infolist():
                    destination = (extracted / entry.filename).resolve()
                    assert destination.is_relative_to(extracted) and not Path(entry.filename).is_absolute()
                    assert not ((entry.external_attr >> 16) & 0o170000 == 0o120000), 'Archive symlinks are not allowed'
                package.extractall(extracted)
            spec = extracted
            assert json.loads((spec / 'package.json').read_text(encoding='utf-8'))['version'] == '0.3.13'
        dump(self.data / 'plugins.json', {'plugins': [{'spec': str(spec)}]})
        (self.data / 'whatsnew-quiet-day').write_text(time.strftime('%Y-%m-%d'), encoding='utf-8')
        print('ISOLATION ' + json.dumps({'task': str(self.task), 'exe': str(self.exe), 'config': str(self.data),
              'home': self.env['HOME'], 'appdata': self.env['APPDATA'], 'cache': str(self.data / 'cache'),
              'webPort': self.web_port, 'gatewayPort': self.gateway_port, 'proxyPort': self.services.deny_port,
              'sourceExeSha256': self.original_hash}, ensure_ascii=False), flush=True)

    def request(self, path, data=None):
        url = self.origin + path
        assert allowed_url(url, self.ports)
        headers = {'content-type': 'application/json', 'Origin': self.origin}
        req = urllib.request.Request(url, data=None if data is None else json.dumps(data).encode(),
                                     headers=headers, method='GET' if data is None else 'POST')
        with self.opener.open(req, timeout=45) as response:
            raw = response.read()
            return json.loads(raw) if raw else None

    def start(self):
        self.job = OwnJob()
        self.log = open(self.task / 'magpie.log', 'a', encoding='utf-8')
        self.child = subprocess.Popen([str(self.exe), 'web', '--addr', f'127.0.0.1:{self.web_port}',
                                      '--no-open', '--gateway'], cwd=self.task, env=self.env,
                                     stdin=subprocess.DEVNULL, stdout=self.log, stderr=self.log,
                                     creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        self.job.assign(self.child)
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            if self.child.poll() is not None:
                raise RuntimeError('Real Magpie exited during startup: ' + self.logs())
            try:
                self.opener.open(self.origin + '/?k=' + self.key, timeout=2).close()
                self.request('/api/providers')
                print('GO_PANEL_READY ' + json.dumps({'pid': self.child.pid, 'origin': self.origin}), flush=True)
                return
            except (OSError, urllib.error.URLError):
                time.sleep(0.2)
        raise TimeoutError('Real Magpie web did not become ready: ' + self.logs())

    def logs(self):
        if self.log:
            self.log.flush()
        path = self.task / 'magpie.log'
        return path.read_text(encoding='utf-8', errors='replace')[-6000:] if path.exists() else ''

    def stop(self):
        if self.child and self.child.poll() is None:
            with contextlib.suppress(Exception):
                self.request('/api/quit', {})
            try:
                self.child.wait(timeout=6)
            except subprocess.TimeoutExpired:
                self.job.close()
                self.child.wait(timeout=10)
        if self.job:
            self.job.close()
            self.job = None
        if self.log:
            self.log.close()
            self.log = None
        self.child = None

    def browser_context(self, playwright):
        self.context = playwright.chromium.launch_persistent_context(str(self.task / 'browser-profile'),
            executable_path=str(self.args.chromium), headless=True, env=self.env,
            downloads_path=str(self.task / 'downloads'), viewport={'width': 1440, 'height': 1080},
            locale='zh-CN', reduced_motion='reduce',
            args=['--disable-background-networking', '--disable-component-update', '--disable-sync',
                  '--disable-domain-reliability', '--no-first-run', '--no-default-browser-check',
                  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE ::1'])
        self.context.route('**/*', self.browser_route)
        page = self.context.pages[0] if self.context.pages else self.context.new_page()
        page.set_default_timeout(20000)
        page.on('pageerror', lambda error: self.page_errors.append(str(error)))
        page.on('dialog', lambda dialog: dialog.accept())
        page.goto(self.origin + '/?k=' + self.key + '&view=providers', wait_until='networkidle')
        return page

    def browser_route(self, route):
        url = route.request.url
        if allowed_url(url, self.ports):
            route.continue_()
        else:
            self.browser_blocked.append(url)
            route.abort('blockedbyclient')

    def inspect(self, page):
        providers = self.request('/api/providers')
        compact = {key: value for key, value in providers.items() if key not in ('presets', 'subs')}
        print('PROVIDERS ' + json.dumps(compact, ensure_ascii=False)[:18000], flush=True)
        print('PLUGINS ' + json.dumps(self.request('/api/plugins'), ensure_ascii=False)[:12000], flush=True)
        print('DOM ' + json.dumps(page.evaluate('''() => ({text:document.body.innerText.slice(0,14000),
            buttons:[...document.querySelectorAll('button')].filter(e=>e.getClientRects().length).map(e=>({text:e.textContent.trim(),title:e.title,id:e.id,cls:e.className})),
            inputs:[...document.querySelectorAll('input,select')].filter(e=>e.getClientRects().length).map(e=>({tag:e.tagName,id:e.id,type:e.type,placeholder:e.placeholder}))})'''), ensure_ascii=False), flush=True)
        page.screenshot(path=str(self.task / 'providers-initial.png'), full_page=True)

    def disk_state(self):
        return json.loads((self.data / 'ua-pro' / 'ua-pro.json').read_text(encoding='utf-8'))

    def disk_auth(self):
        return json.loads((self.data / 'plugin-auth.json').read_text(encoding='utf-8'))

    def provider(self, site):
        return next((item for item in self.request('/api/providers')['providers']
                     if item['id'].lower() == ('ua-pro-' + site).lower()), None)

    def assert_fgg(self, original):
        state = self.disk_state()
        kept = next(item for item in state['connections'] if item['siteId'] == 'fgg')
        assert kept == original, ('Unrelated fgg connection changed', kept)
        auth = self.disk_auth()
        slot = marker_slot('ua-pro-fgg', original['id'])
        assert auth[slot]['metadata']['uaConnectionId'] == original['id']
        provider = self.provider('fgg')
        assert provider and any(item['id'] == 'gpt-fgg-panel-fixture' for item in provider['models']), provider
        assert any(item['user'] == 'fgg' for item in provider['account']['logins']), provider

    def open_management(self, page):
        page.goto(self.origin + '/?view=providers', wait_until='networkidle')
        page.locator('#addProvider').click()
        page.get_by_role('button', name='UA PRO', exact=True).click()
        with page.expect_response(lambda r: '/api/plugin-signin' in r.url and '/prompt' not in r.url and r.request.method == 'POST') as response:
            page.get_by_role('button', name='打开 UA PRO 管理', exact=True).click()
        flow = response.value.json()
        url = flow.get('url')
        assert url, flow
        parsed = urllib.parse.urlsplit(url)
        assert parsed.hostname == '127.0.0.1' and parsed.scheme == 'http' and parsed.port
        self.ports.add(parsed.port)
        management = self.context.new_page()
        management.on('dialog', lambda dialog: dialog.accept())
        management.goto(url, wait_until='networkidle')
        management.locator('#pro-shell[data-ready="true"]').wait_for()
        state = management.evaluate('''async () => (await fetch(new URL('api/pro/state',location.href))).json()''')
        assert state['runtime']['mode'] == 'host', state['runtime']
        assert Path(state['runtime']['storagePath']).resolve().is_relative_to(self.task), state['runtime']
        return management

    def submit_native_prompt(self, page, value, expected_key):
        form = page.locator('.callback-form')
        form.wait_for()
        field = form.locator('input,select')
        field.wait_for()
        if field.evaluate('(e)=>e.tagName') == 'SELECT':
            field.select_option(value)
        else:
            field.fill(value)
        if expected_key == 'upstreamKey':
            assert field.get_attribute('type') == 'password'
            page.screenshot(path=str(self.task / 'native-key-masked.png'), full_page=True)
        with page.expect_response(lambda r: r.url.endswith('/api/plugin-signin/prompt') and r.request.method == 'POST') as response:
            form.get_by_role('button', name='下一步', exact=True).click()
        result = response.value.json()
        assert result.get('inputs', {}).get(expected_key) == value, result
        return result

    def login_acceptance(self, page, independent=False):
        provider_id = 'ua-pro-fgg' if independent else 'ua-pro'
        provider_label = 'UA PRO · fgg' if independent else 'UA PRO'
        new_key = 'dummy-panel-fgg-native-key' if independent else 'dummy-panel-native-key'
        base_url = self.services.base_url + ('/fgg' if independent else '/native')
        original_auths = self.disk_auth()
        original_fgg = next(item for item in self.disk_state()['connections'] if item['id'] == 'panel-legacy-fgg')
        page.goto(self.origin + '/?view=providers', wait_until='networkidle')
        page.locator('#addProvider').click()
        page.get_by_role('button', name=provider_label, exact=True).click()
        page.get_by_role('button', name='连接上游 API key', exact=True).click()
        page.get_by_role('textbox', name='上游 Base URL', exact=True).wait_for()
        self.brief(page, 'native-base-url')
        result = self.submit_native_prompt(page, base_url, 'baseURL')
        assert result.get('prompt', {}).get('key') == 'upstreamKey', result
        key_input = page.locator('.callback-form input')
        key_input.wait_for()
        assert key_input.get_attribute('type') == 'password', 'Native upstream key must be masked'
        self.brief(page, 'native-key')
        result = self.submit_native_prompt(page, new_key, 'upstreamKey')
        assert result.get('prompt', {}).get('key') == 'uaTemplate', result
        options = result['prompt']['options']
        values = [option['value'] for option in options]
        assert all(value in values for value in ('auto', 'passthrough', 'template:custom.panel-web@1')), values
        page.get_by_role('button', name='Panel Web template @1 · custom.panel-web', exact=True).wait_for()
        self.brief(page, 'native-template')
        with page.expect_response(lambda r: r.url.endswith('/api/plugin-signin/prompt') and r.request.method == 'POST') as response:
            page.get_by_role('button', name='Panel Web template @1 · custom.panel-web', exact=True).click()
        result = response.value.json()
        assert result.get('inputs', {}).get('uaTemplate') == 'template:custom.panel-web@1', result
        assert result.get('prompt', {}).get('key') == 'uaProtocol', result
        options = result['prompt']['options']
        option = next(item for item in options if item['value'] == 'responses')
        page.get_by_role('button', name=option['label'], exact=True).wait_for()
        self.brief(page, 'native-protocol')
        # The last protocol choice invokes /api/plugin-signin after the final prompt returns null.
        with page.expect_response(lambda r: r.url.endswith('/api/plugin-signin') and r.request.method == 'POST') as response:
            page.get_by_role('button', name=option['label'], exact=True).click()
        final = response.value.json()
        assert response.value.ok and final.get('state') == 'done', final
        assert page.locator('.callback-form input[type="password"]:visible').count() == 0
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            auths = self.disk_auth()
            native = [(key, value) for key, value in auths.items() if value.get('key') == new_key]
            if native:
                break
            time.sleep(0.1)
        assert len(native) == 1, auths
        slot, auth = native[0]
        assert slot == provider_id or slot.startswith(provider_id + '#'), slot
        if independent:
            assert slot not in original_auths, ('New fgg login overwrote an existing slot', slot)
        for original_slot, original in original_auths.items():
            assert auths[original_slot] == original, ('Existing account changed', original_slot)
        assert auth['metadata']['uaTemplate'] == 'template:custom.panel-web@1', auth
        assert auth['metadata']['protocol'] == 'responses', auth
        assert 'upstreamKey' not in auth['metadata'] and 'uaProtocol' not in auth['metadata'], auth
        # Native connection materializes when the host asks its models.
        page.goto(self.origin + '/?view=providers', wait_until='networkidle')
        state = self.request('/api/providers')
        deadline = time.monotonic() + 20
        connection = None
        while time.monotonic() < deadline:
            connection = next((item for item in self.disk_state()['connections']
                               if item.get('auth', {}).get('account') == slot), None)
            if connection:
                break
            self.request('/api/providers')
            time.sleep(0.2)
        assert connection, ('Native connection was not materialized', self.disk_state()['connections'])
        assert connection['binding'] == {'mode': 'template', 'id': 'custom.panel-web', 'revision': 1}, connection
        native_provider = next(item for item in state['providers'] if item['id'] == provider_id)
        assert native_provider['account']['logins'], native_provider
        assert next(item for item in self.disk_state()['connections'] if item['id'] == 'panel-legacy-fgg') == original_fgg
        if independent:
            assert len(native_provider['account']['logins']) == 2, native_provider
            assert connection['siteId'] == 'fgg' and connection['independent'] is True, connection
            print('INDEPENDENT_NATIVE_ACCOUNT ' + json.dumps({'provider': provider_id, 'newSlot': slot,
                  'oldSlotKept': marker_slot('ua-pro-fgg', original_fgg['id']),
                  'binding': connection['binding'], 'protocol': auth['metadata']['protocol']}, ensure_ascii=False), flush=True)
            self.brief(page, 'independent-native-login-complete')
            print('PASS independent fgg native login: new ua-pro-fgg account slot, original fgg account/model/connection preserved, custom template @1 and responses bound', flush=True)
            return
        gateway = f'http://127.0.0.1:{self.gateway_port}/v1/responses'
        body = {'model': 'ua-pro/gpt-panel-native', 'input': 'Say OK', 'stream': False}
        request = urllib.request.Request(gateway, data=json.dumps(body).encode(), headers={'content-type': 'application/json'})
        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=45) as response:
            reply = json.loads(response.read())
        assert reply.get('status') == 'completed', reply
        observed = [request for request in self.services.requests if request['path'].endswith('/responses')]
        assert observed and observed[-1]['headers'].get('x-panel-template') == 'custom-v1', observed
        assert observed[-1]['headers'].get('authorization') == 'Bearer dummy-panel-native-key', observed[-1]
        self.brief(page, 'native-login-complete')
        print('PASS native Go panel: baseURL → masked upstreamKey → custom.panel-web@1 → responses; no second Key; gateway template header confirmed', flush=True)

    def legacy_actions(self, page):
        page.goto(self.origin + '/?view=providers', wait_until='networkidle')
        row = page.locator('.row.provider[data-id="ua-pro-Gemini"]')
        row.wait_for()
        with page.expect_response(lambda r: r.request.method == 'POST' and '/api/provider/' in r.url) as response:
            row.locator('[role="switch"]').click()
        toggle_response = response.value
        toggle_result = toggle_response.json()
        print('LEGACY_TOGGLE_HTTP ' + str(toggle_response.status) + ' ' + json.dumps(toggle_result, ensure_ascii=False), flush=True)
        assert toggle_response.status == 400 and 'ua-pro-Gemini' in toggle_result.get('error', ''), toggle_result
        self.brief(page, 'legacy-toggle-result')
        page.goto(self.origin + '/?view=providers', wait_until='networkidle')
        page.locator('.row.provider[data-id="ua-pro-Gemini"] .who').click()
        page.locator('.editor .bar').get_by_role('button', name='移除', exact=True).click()
        with page.expect_response(lambda r: r.request.method in ('POST', 'DELETE') and '/api/provider/' in r.url) as response:
            page.get_by_role('alertdialog').get_by_role('button', name='移除', exact=True).click()
        remove_response = response.value
        remove_result = remove_response.json()
        dump(self.task / 'legacy-remove-response.json', remove_result)
        print('LEGACY_REMOVE_HTTP ' + json.dumps({'status': remove_response.status,
              'providers': [item['id'] for item in remove_result.get('providers', [])],
              'excluded': [item.get('provider') for item in remove_result.get('excluded', [])],
              'error': remove_result.get('error')}, ensure_ascii=False), flush=True)
        assert remove_response.ok
        assert 'ua-pro-Gemini' in [item['id'] for item in remove_result['providers']]
        assert 'ua-pro-Gemini' in [item.get('provider') for item in remove_result['excluded']]
        self.brief(page, 'legacy-remove-result')

    def assert_deleted(self, page, fgg, label):
        from playwright.sync_api import expect
        assert not any(item['siteId'].lower() == 'gemini' for item in self.disk_state()['connections'])
        assert not any(key.lower().split('#')[0] == 'ua-pro-gemini' for key in self.disk_auth())
        self.assert_fgg(fgg)
        page.goto(self.origin + '/?view=providers', wait_until='networkidle')
        state = self.request('/api/providers')
        assert not any(item['id'].lower() == 'ua-pro-gemini' for item in state['providers']), state['providers']
        expect(page.locator('.row.provider').filter(has_text='UA PRO · Gemini')).to_have_count(0)
        self.brief(page, label)

    def delete_current(self, page, fgg):
        from playwright.sync_api import expect
        management = self.open_management(page)
        self.brief(management, 'management-before-delete')
        management.get_by_role('link', name='管理连接', exact=True).click()
        card = management.locator('#connection-list .conn-card').filter(has=management.get_by_role('heading', name='Gemini', exact=True))
        expect(card).to_have_count(1)
        card.get_by_role('button', name='编辑', exact=True).click()
        self.brief(management, 'management-gemini-editor')
        assert management.locator('#conn-site').input_value().lower() == 'gemini'
        with management.expect_response(lambda r: '/connections/remove' in r.url and r.request.method == 'POST') as response:
            management.locator('#connection-remove').click()
        result = response.value.json()
        print('CONNECTION_DELETE_HTTP ' + str(response.value.status) + ' ' + json.dumps(result, ensure_ascii=False), flush=True)
        assert response.value.ok, result
        expect(management.locator('#connection-list')).not_to_contain_text('Gemini')
        self.brief(management, 'management-after-delete')
        management.reload(wait_until='networkidle')
        expect(management.locator('#connection-list')).not_to_contain_text('Gemini')
        self.assert_deleted(page, fgg, 'deleted-after-refresh')
        management.close()

    def delete_acceptance(self, page, playwright):
        initial = self.disk_state()
        gemini = next(item for item in initial['connections'] if item['siteId'] == 'Gemini')
        fgg = next(item for item in initial['connections'] if item['siteId'] == 'fgg')
        assert marker_slot('ua-pro-Gemini', gemini['id']) in self.disk_auth()
        assert self.provider('Gemini'), 'Legacy uppercase provider was not loaded'
        self.brief(page, 'legacy-provider-list')
        self.legacy_actions(page)
        self.assert_fgg(fgg)
        self.delete_current(page, fgg)
        self.close_browser()
        self.stop()
        self.start()
        page = self.browser_context(playwright)
        self.assert_deleted(page, fgg, 'deleted-after-restart')
        print('PASS deleted connection stayed absent after refresh and Go restart; fgg provider/model/account preserved', flush=True)

    def canonical_acceptance(self, page, playwright, fgg):
        state = self.request('/api/providers')
        dump(self.task / 'upgraded-providers-response.json', state)
        matching = [item for item in state['providers'] if item['id'].lower() == 'ua-pro-gemini']
        print('UPGRADED_GEMINI_IDS ' + json.dumps({'active': [item['id'] for item in matching],
              'excluded': state.get('excluded', []),
              'pluginIds': [item['id'] for item in state.get('plugins', [])]}, ensure_ascii=False), flush=True)
        if not matching:
            # The legacy remove may now be correctly respected after canonicalizing.
            self.assert_fgg(fgg)
            assert any(key.split('#')[0] == 'ua-pro-gemini' for key in self.disk_auth())
            restore = page.get_by_role('button', name='加回来', exact=True)
            if not restore.count():
                page.locator('#addProvider').click()
                candidate = page.get_by_role('button', name='UA PRO · Gemini', exact=True)
                candidate.wait_for()
                self.brief(page, 'legacy-hidden-add-candidates')
                candidate.click()
                self.brief(page, 'legacy-hidden-add-action')
                # The host has no visible Add-back link for a differently cased
                # legacy hidden entry. Perform the same official single-provider
                # Show action from this authenticated panel, preserving its old id.
                auth_before = self.disk_auth()
                connections_before = self.disk_state()['connections']
                print('EXPLICIT_LEGACY_RESTORE POST /api/provider/show {"id":"ua-pro-Gemini"}', flush=True)
                restored = page.evaluate('''async () => {
                    const response = await fetch('/api/provider/show', {
                        method:'POST', headers:{'content-type':'application/json'},
                        body:JSON.stringify({id:'ua-pro-Gemini'})
                    });
                    return {status:response.status, body:await response.json()};
                }''')
                dump(self.task / 'legacy-explicit-show-response.json', restored)
                print('LEGACY_RESTORE_HTTP ' + json.dumps({'status': restored['status'],
                    'providers': [item['id'] for item in restored['body'].get('providers', [])],
                    'excluded': [item.get('provider') for item in restored['body'].get('excluded', [])],
                    'error': restored['body'].get('error')}, ensure_ascii=False), flush=True)
                assert restored['status'] == 200, restored
                assert self.disk_auth() == auth_before, 'Show action changed an account credential'
                assert self.disk_state()['connections'] == connections_before, 'Show action changed a saved connection'
                page.goto(self.origin + '/?view=providers', wait_until='networkidle')
                state = self.request('/api/providers')
                matching = [item for item in state['providers'] if item['id'].lower() == 'ua-pro-gemini']
                self.brief(page, 'legacy-explicit-show-restored')
                self.assert_fgg(fgg)
            else:
                restore.wait_for(timeout=10000)
                with page.expect_response(lambda r: r.request.method == 'POST' and '/api/' in r.url) as response:
                    restore.click()
                assert response.value.ok, response.value.text()
                page.reload(wait_until='networkidle')
                state = self.request('/api/providers')
                matching = [item for item in state['providers'] if item['id'].lower() == 'ua-pro-gemini']
                self.brief(page, 'initial-legacy-hidden-restored')
        assert len(matching) == 1, matching
        assert matching[0]['id'] == 'ua-pro-gemini', matching
        migrated = next(item for item in self.disk_state()['connections'] if item['id'] == 'panel-legacy-Gemini')
        assert migrated['siteId'] == 'Gemini', 'Display siteId must remain unchanged'
        assert not any(key.split('#')[0] == 'ua-pro-Gemini' for key in self.disk_auth()), self.disk_auth()
        row = page.locator('.row.provider[data-id="ua-pro-gemini"]')
        row.wait_for()
        with page.expect_response(lambda r: r.request.method == 'POST' and '/api/provider/' in r.url) as response:
            row.locator('[role="switch"]').click()
        assert response.value.ok, response.value.text()
        page.reload(wait_until='networkidle')
        fold = page.get_by_text('已关闭的供应商', exact=False)
        if fold.count():
            fold.first.click()
        row = page.locator('.row.provider[data-id="ua-pro-gemini"]')
        with page.expect_response(lambda r: r.request.method == 'POST' and '/api/provider/' in r.url) as response:
            row.locator('[role="switch"]').click()
        assert response.value.ok, response.value.text()
        self.assert_fgg(fgg)
        # Host Remove hides a provider; its connection and credential must remain
        # available for an explicit restore. It is separate from Delete connection.
        page.reload(wait_until='networkidle')
        page.locator('.row.provider[data-id="ua-pro-gemini"] .who').click()
        page.locator('.editor .bar').get_by_role('button', name='移除', exact=True).click()
        with page.expect_response(lambda r: r.request.method in ('POST', 'DELETE') and '/api/provider/' in r.url) as response:
            page.get_by_role('alertdialog').get_by_role('button', name='移除', exact=True).click()
        hidden = response.value.json()
        dump(self.task / 'canonical-remove-response.json', hidden)
        print('CANONICAL_REMOVE_HTTP ' + json.dumps({'status': response.value.status,
              'providers': [item['id'] for item in hidden.get('providers', [])],
              'excluded': [item.get('provider') for item in hidden.get('excluded', [])]}, ensure_ascii=False), flush=True)
        assert response.value.ok, hidden
        assert not any(item['id'].lower() == 'ua-pro-gemini' for item in hidden['providers']), hidden['providers']
        assert any(item.get('provider') == 'ua-pro-gemini' for item in hidden['excluded']), hidden['excluded']
        assert any(item['id'] == 'panel-legacy-Gemini' for item in self.disk_state()['connections'])
        assert any(key.split('#')[0] == 'ua-pro-gemini' for key in self.disk_auth())
        page.goto(self.origin + '/?view=providers', wait_until='networkidle')
        self.brief(page, 'upgraded-provider-hidden')
        assert page.locator('.row.provider[data-id="ua-pro-gemini"]').count() == 0
        self.assert_fgg(fgg)
        self.close_browser()
        self.stop()
        self.start()
        page = self.browser_context(playwright)
        state = self.request('/api/providers')
        assert not any(item['id'].lower() == 'ua-pro-gemini' for item in state['providers']), state['providers']
        assert page.locator('.row.provider[data-id="ua-pro-gemini"]').count() == 0
        assert any(item['id'] == 'panel-legacy-Gemini' for item in self.disk_state()['connections'])
        assert any(key.split('#')[0] == 'ua-pro-gemini' for key in self.disk_auth())
        self.assert_fgg(fgg)
        self.brief(page, 'upgraded-provider-hidden-after-restart')
        restore = page.get_by_role('button', name='加回来', exact=True)
        restore.wait_for()
        with page.expect_response(lambda r: r.request.method == 'POST' and '/api/' in r.url) as response:
            restore.click()
        assert response.value.ok, response.value.text()
        page.reload(wait_until='networkidle')
        restored = [item for item in self.request('/api/providers')['providers'] if item['id'].lower() == 'ua-pro-gemini']
        assert len(restored) == 1 and restored[0]['id'] == 'ua-pro-gemini', restored
        assert page.locator('.row.provider[data-id="ua-pro-gemini"]').count() == 1
        self.assert_fgg(fgg)
        self.brief(page, 'upgraded-provider-restored')
        self.delete_current(page, fgg)
        self.close_browser()
        self.stop()
        self.start()
        page = self.browser_context(playwright)
        self.assert_deleted(page, fgg, 'upgraded-deleted-after-restart')

    def upgrade_acceptance(self, page, playwright):
        # The same portable data, browser profile and Go provider cache are reused.
        original = self.disk_state()
        assert next(item for item in original['connections'] if item['id'] == 'panel-legacy-Gemini')['siteId'] == 'Gemini'
        fgg = next(item for item in original['connections'] if item['siteId'] == 'fgg')
        self.legacy_actions(page)
        cache = {str(path.relative_to(self.data)): sha256(path) for path in self.data.rglob('*')
                 if path.is_file() and 'cache' in path.parts}
        dump(self.task / 'pre-upgrade-cache-sha256.json', cache)
        assert cache, 'The legacy Go host did not leave a cache fixture'
        self.close_browser()
        self.stop()
        dump(self.data / 'plugins.json', {'plugins': [{'spec': str(self.args.plugin_dir.resolve())}]})
        # No cache is deleted; only the isolated manifest points to the new plugin.
        print('UPGRADE ' + json.dumps({'oldVersion': '0.3.13', 'currentPlugin': str(self.args.plugin_dir.resolve()),
              'reusedData': str(self.data), 'preservedCacheFiles': len(cache)}, ensure_ascii=False), flush=True)
        self.start()
        page = self.browser_context(playwright)
        self.brief(page, 'upgraded-provider-list')
        self.canonical_acceptance(page, playwright, fgg)
        print('PASS old ZIP → current plugin with original Go cache: one canonical Gemini, switch works, delete/refresh/restart stay absent, fgg preserved', flush=True)

    def brief(self, page, label):
        value = page.evaluate('''() => ({text:document.body.innerText.slice(-9000),
            buttons:[...document.querySelectorAll('button')].filter(e=>e.getClientRects().length).map(e=>({text:e.textContent.trim(),title:e.title,id:e.id,cls:e.className})).filter(e=>e.text||e.title),
            inputs:[...document.querySelectorAll('input,select')].filter(e=>e.getClientRects().length).map(e=>({tag:e.tagName,id:e.id,type:e.type,placeholder:e.placeholder,options:e.options?[...e.options].map(o=>({text:o.text,value:o.value})):undefined}))})''')
        dump(self.task / (label + '.json'), value)
        (self.task / (label + '.html')).write_text(page.content(), encoding='utf-8')
        summary = {'text': value['text'][-2200:], 'inputs': value['inputs'],
                   'buttons': [item for item in value['buttons'] if item['cls'] in ('acc-more', 'text danger')
                               or item['text'] in ('下一步', '继续', '登录', '移除账号', '删除独立连接')]}
        print(label.upper() + ' ' + json.dumps(summary, ensure_ascii=False), flush=True)
        page.screenshot(path=str(self.task / (label + '.png')), full_page=True)

    def close_browser(self):
        if self.context:
            try:
                self.context.close()
            finally:
                self.context = None

    def close(self):
        try:
            with contextlib.suppress(Exception):
                self.close_browser()
        finally:
            self.stop()
        assert sha256(self.args.exe) == self.original_hash, 'The source Magpie binary changed'


def remove_own_task(task):
    task = checked_task(task)
    if not task.exists():
        return
    for path in task.rglob('*'):
        if path.is_symlink() or path.is_junction():
            raise ValueError('Refusing cleanup across a symlink/junction: ' + str(path))
    for _ in range(30):
        try:
            shutil.rmtree(task)
            return
        except PermissionError:
            time.sleep(0.2)
    shutil.rmtree(task)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--exe', type=Path, default=DEFAULT_EXE)
    parser.add_argument('--bun', type=Path, default=DEFAULT_BUN)
    parser.add_argument('--chromium', type=Path, default=DEFAULT_CHROMIUM)
    parser.add_argument('--plugin-dir', type=Path, default=ROOT)
    parser.add_argument('--scenario', choices=['probe', 'delete', 'login', 'login-fgg', 'canonical', 'upgrade', 'all'], default='all')
    parser.add_argument('--legacy-zip', type=Path,
                        default=ROOT / 'releases' / 'github-v0.3.13' / 'ua-pro-0.3.13-release.zip')
    parser.add_argument('--fixture-accounts', action='store_true',
                        help='Windows only: enable accounts from the fully isolated empty profile')
    parser.add_argument('--keep-scratch', action='store_true', help='Keep only this run\'s scratch for immediate inspection')
    args = parser.parse_args()
    if args.scenario != 'probe' and not args.fixture_accounts:
        parser.error('Real provider/login acceptance requires --fixture-accounts for the isolated Windows profile')
    if args.scenario in ('upgrade', 'all'):
        if not args.legacy_zip.is_file() or not args.legacy_zip.resolve().is_relative_to(ROOT):
            parser.error('Upgrade requires this project\'s existing legacy release ZIP')
    for path in (args.exe, args.bun, args.chromium):
        if not path.is_file():
            parser.error('Required local executable is absent: ' + str(path))
    if not args.plugin_dir.resolve().is_relative_to(ROOT.resolve()):
        parser.error('Plugin directory must be inside this project')
    SCRATCH.mkdir(parents=True, exist_ok=True)
    task = checked_task(tempfile.mkdtemp(prefix='ua-provider-panel-', dir=SCRATCH))
    services = LoopbackServices().start()
    panel = RealPanel(task, args, services)
    try:
        panel.prepare()
        panel.start()
        from playwright.sync_api import sync_playwright
        original_env = dict(os.environ)
        os.environ.clear()
        os.environ.update(panel.env)
        try:
            with sync_playwright() as playwright:
                try:
                    page = panel.browser_context(playwright)
                    if args.scenario == 'probe':
                        panel.brief(page, 'provider-list')
                        if args.fixture_accounts:
                            page.get_by_text('UA PRO · Gemini', exact=False).first.click()
                            panel.brief(page, 'gemini-editor')
                            page.locator('.acc-more').click()
                            panel.brief(page, 'gemini-account-menu')
                            page.goto(panel.origin + '/?view=providers', wait_until='networkidle')
                            page.locator('#addProvider').click()
                            page.get_by_role('button', name='UA PRO', exact=True).click()
                            page.get_by_role('button', name='连接上游 API key', exact=True).click()
                            page.wait_for_function('''() => [...document.querySelectorAll('input')].some(e => e.getClientRects().length && /https:\\/\\//.test(e.placeholder)) || document.body.innerText.includes('登录失败')''', timeout=25000)
                            panel.brief(page, 'native-first-prompt')
                    elif args.scenario == 'login':
                        panel.login_acceptance(page)
                    elif args.scenario == 'login-fgg':
                        panel.login_acceptance(page, independent=True)
                    elif args.scenario in ('delete', 'canonical'):
                        fgg = next(item for item in panel.disk_state()['connections'] if item['siteId'] == 'fgg')
                        panel.canonical_acceptance(page, playwright, fgg)
                        print('PASS current canonical provider footer hide/restore/delete/restart', flush=True)
                    elif args.scenario == 'upgrade':
                        panel.upgrade_acceptance(page, playwright)
                    else:
                        panel.upgrade_acceptance(page, playwright)
                        page = panel.context.pages[0]
                        panel.login_acceptance(page)
                except Exception:
                    if panel.context:
                        with contextlib.suppress(Exception):
                            failed_page = panel.context.pages[0]
                            print('FAIL_DOM ' + failed_page.locator('body').inner_text()[:12000], flush=True)
                            failed_page.screenshot(path=str(task / 'failure.png'), full_page=True)
                    raise
                finally:
                    panel.close_browser()
        finally:
            os.environ.clear()
            os.environ.update(original_env)
        assert not panel.page_errors, ('Browser script errors', panel.page_errors)
        print('PASS real Go panel scenario=' + args.scenario, flush=True)
    except Exception:
        print('GO_LOG ' + panel.logs(), flush=True)
        if panel.context:
            with contextlib.suppress(Exception):
                failed_page = panel.context.pages[0]
                print('FAIL_DOM ' + failed_page.locator('body').inner_text()[:12000], flush=True)
                failed_page.screenshot(path=str(task / 'failure.png'), full_page=True)
        raise
    finally:
        panel.close()
        services.close()
        print('NETWORK ' + json.dumps({'mockRequests': len(services.requests), 'proxyDenied': services.denied,
              'browserBlocked': panel.browser_blocked, 'pageErrors': panel.page_errors}, ensure_ascii=False)[:10000], flush=True)
        if args.keep_scratch:
            print('SCRATCH_RETAINED ' + str(task), flush=True)
        else:
            remove_own_task(task)
            print('CLEANED ' + str(task), flush=True)


if __name__ == '__main__':
    main()
