import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path
from urllib.parse import urljoin
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
PLUGIN_DIR = Path(os.environ.get('UA_HOST_UI_PLUGIN_DIR') or ROOT).resolve()
PLUGIN_VERSION = json.loads((PLUGIN_DIR / 'package.json').read_text(encoding='utf-8'))['version']
SCRATCH = ROOT / 'runtime' / 'scratch'
HOST = Path(r'D:/TEST/magpie-main/internal/plugin/host.js')
BUN = Path(r'D:/Program/node/node_global/node_modules/bun/bin/bun.exe')
BROWSERS = {
    'chromium': r'C:\Users\11032\AppData\Local\ms-playwright\chromium-1248\chrome-win64\chrome.exe',
    'webkit': r'C:\Users\11032\AppData\Local\ms-playwright\webkit-2311\Playwright.exe',
}
RUNTIME = os.environ.get('UA_HOST_UI_RUNTIME') or shutil.which('node') or 'node'
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def clean_env(home):
    env = {key: value for key, value in os.environ.items() if not key.startswith((
        'ANTHROPIC_', 'CLAUDE_', 'MAGPIE_', 'CODEX_', 'OPENAI_', 'XDG_', 'UA_PRO_'))}
    for name in ('NODE_OPTIONS', 'BUN_OPTIONS', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'NODE_USE_ENV_PROXY'):
        env.pop(name, None)
    env.update(HOME=str(home), USERPROFILE=str(home), APPDATA=str(home), LOCALAPPDATA=str(home),
               TMP=str(home), TEMP=str(home), TMPDIR=str(home),
               XDG_CONFIG_HOME=str(home / 'xdg-config'), XDG_CACHE_HOME=str(home / 'xdg-cache'),
               BUN_RUNTIME_TRANSPILER_CACHE_PATH=str(home / 'bun-cache'))
    return env


def http_json(url, data=None, timeout=30):
    request = urllib.request.Request(url, data=None if data is None else json.dumps(data).encode('utf-8'),
                                     headers={'content-type': 'application/json'},
                                     method='GET' if data is None else 'POST')
    with OPENER.open(request, timeout=timeout) as response:
        return json.loads(response.read().decode('utf-8'))


def pro_state(management_url):
    return http_json(urljoin(management_url, 'api/pro/state'))


def provider_ids(providers):
    return [provider['id'] for provider in providers]


def provider_by_id(providers, provider_id):
    return next((provider for provider in providers if provider['id'] == provider_id), None)


def assert_bridge_shape(providers, accounts):
    for provider in providers:
        assert set(provider) == {'id', 'name', 'models'}, provider
        assert isinstance(provider['name'], str) and provider['name']
        assert isinstance(provider['models'], list) and all(isinstance(model, str) for model in provider['models']), provider
    for account in accounts:
        assert set(account) == {'name', 'uaConnectionId'}, account
    serialized = json.dumps([providers, accounts])
    for leaked in ('dummy-web-key', 'dummy-separate-key', 'authorization', 'x-api-key'):
        assert leaked not in serialized, f'bridge leaked {leaked}'


def remove_tree(path):
    for _ in range(20):
        try:
            shutil.rmtree(path)
            return
        except FileNotFoundError:
            return
        except PermissionError:
            time.sleep(0.25)
    shutil.rmtree(path)


def check(playwright, engine, width):
    SCRATCH.mkdir(parents=True, exist_ok=True)
    taskdir = Path(tempfile.mkdtemp(prefix=f'ua-host-ui-{engine}-{width}-', dir=SCRATCH))
    home = taskdir / 'home'
    for directory in (home, home / 'xdg-config', home / 'xdg-cache', home / 'bun-cache'):
        directory.mkdir(parents=True, exist_ok=True)
    env = clean_env(home)
    child = subprocess.Popen(
        [RUNTIME, str(ROOT / 'scripts/ua-host-ui-fixture.mjs'), str(taskdir), str(HOST), str(BUN), str(PLUGIN_DIR)],
        cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding='utf-8', errors='replace')
    browser = None
    page = None
    errors = []
    console_errors = []
    failed = False
    info = None
    try:
        line = child.stdout.readline()
        if not line:
            child.wait(timeout=10)
            raise RuntimeError('fixture did not start: ' + (child.stderr.read() or 'no stderr'))
        info = json.loads(line)
        browser = getattr(playwright, engine).launch(executable_path=BROWSERS[engine], headless=True)
        context = browser.new_context(viewport={'width': width, 'height': 950}, reduced_motion='reduce', locale='zh-CN')
        page = context.new_page()
        page.set_default_timeout(15000)
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.on('console', lambda message: console_errors.append(message.text) if message.type == 'error' else None)
        page.on('dialog', lambda dialog: dialog.accept())

        # 1. Real management URL from the real host, clean store, host mode visible.
        page.goto(info['managementUrl'], wait_until='networkidle')
        expect(page.locator('#pro-shell')).to_have_attribute('data-ready', 'true')
        expect(page.locator('#pro-runtime')).to_have_text('Magpie 插件宿主')
        expect(page.locator('#host-sync')).to_be_visible()
        state = pro_state(info['managementUrl'])
        assert state['runtime']['mode'] == 'host', state['runtime']
        assert state['application']['version'] == PLUGIN_VERSION, state['application']
        expect(page.locator('#pro-version')).to_have_text(PLUGIN_VERSION)
        assert len(state['templates']) == 4, len(state['templates'])
        assert len({item['id'] for item in state['templates']}) == 3
        assert state['connections'] == [], state['connections']

        # 2. The overview "管理连接" link is a working in-page navigation link.
        page.get_by_role('link', name='管理连接', exact=True).click()
        expect(page.locator('#view-connections')).to_be_visible()
        expect(page.locator('#pro-title')).to_have_text('连接与模型')

        # 3. Add a normal connection, fetch models from the loopback mock, append, save.
        page.click('#connection-new')
        page.fill('#conn-name', 'Web registered')
        page.fill('#conn-base', info['baseURL'])
        page.fill('#conn-key', 'dummy-web-key')
        expect(page.locator('#conn-protocol')).to_have_value('auto')
        page.click('#conn-model-fetch')
        expect(page.locator('#conn-model-status')).to_contain_text('已获取 1 个模型')
        expect(page.locator('#conn-model-options option')).to_have_count(1)
        page.select_option('#conn-model-options', ['gpt-web-fixture'])
        page.click('#conn-model-add')
        expect(page.locator('#conn-models')).to_have_value('gpt-web-fixture')
        page.click('#connection-save')
        expect(page.locator('#pro-status')).to_contain_text('已保存并注册到宿主')
        expect(page.locator('#connection-list')).to_contain_text('Web registered')

        state = pro_state(info['managementUrl'])
        assert len(state['connections']) == 1, state['connections']
        connection = state['connections'][0]
        assert connection['name'] == 'Web registered', connection
        assert connection['models'] == ['gpt-web-fixture'], connection['models']
        status = next(item for item in state['runtime']['connections'] if item['connectionId'] == connection['id'])
        assert status['status'] == 'registered', status
        assert status['provider'] == 'ua-pro', status

        # 4. The real host provider list and its auth slots see the connection.
        providers = http_json(info['bridgeURL'] + '/providers')
        accounts = http_json(info['bridgeURL'] + '/accounts')
        assert_bridge_shape(providers, accounts)
        assert provider_ids(providers) == ['ua-pro'], providers
        normal_provider = provider_by_id(providers, 'ua-pro')
        assert normal_provider['name'] == 'UA PRO', normal_provider
        assert 'gpt-web-fixture' in normal_provider['models'], normal_provider
        marker = next((account for account in accounts if account['uaConnectionId'] == connection['id']), None)
        assert marker and marker['name'] == 'Web registered', accounts
        assert 'ClaudeCodeProfile' not in json.dumps(providers)
        assert not any('separate' in provider_id for provider_id in provider_ids(providers))

        # 5. The connection actually executes through the real host fetch path.
        probe = http_json(info['bridgeURL'] + '/probe', {'connectionId': connection['id'], 'model': 'gpt-web-fixture'}, timeout=45)
        assert probe['status'] == 200, probe
        assert probe['upstreamPath'] == '/v1/responses', probe

        # 6. The UI shows the host registration on the overview too, not only in the save message.
        page.get_by_role('link', name='概览', exact=True).click()
        expect(page.locator('#overview-connections')).to_contain_text('Web registered')
        expect(page.locator('#overview-connections')).to_contain_text('已注册到宿主')

        # 7. A new independent site is saved but must not pretend it is loaded before reload.
        page.get_by_role('link', name='连接与模型', exact=True).click()
        page.click('#connection-new')
        page.fill('#conn-name', 'Separate site')
        page.fill('#conn-base', info['baseURL'])
        page.fill('#conn-key', 'dummy-separate-key')
        page.check('#conn-independent')
        page.fill('#conn-site', 'separate')
        page.click('#connection-save')
        expect(page.locator('#pro-status')).to_contain_text('重载')

        state = pro_state(info['managementUrl'])
        separate = next(item for item in state['connections'] if item['name'] == 'Separate site')
        separate_status = next(item for item in state['runtime']['connections'] if item['connectionId'] == separate['id'])
        assert separate_status['status'] == 'reload-required', separate_status
        assert separate_status['provider'] == 'ua-pro-separate', separate_status
        page.get_by_role('link', name='概览', exact=True).click()
        expect(page.locator('#overview-connections')).to_contain_text('Separate site')
        expect(page.locator('#overview-connections')).to_contain_text('需重载插件')

        # 8. Explicit host sync still reports reload-required and adds no provider.
        expect(page.locator('#host-sync')).to_be_visible()
        page.click('#host-sync')
        expect(page.locator('#pro-status')).to_contain_text('重载')
        providers = http_json(info['bridgeURL'] + '/providers')
        assert 'ua-pro-separate' not in provider_ids(providers), providers
        state = pro_state(info['managementUrl'])
        state_separate = next(item for item in state['runtime']['connections'] if item['connectionId'] == separate['id'])
        assert state_separate['status'] == 'reload-required', state_separate
        accounts = http_json(info['bridgeURL'] + '/accounts')
        assert not any(account['uaConnectionId'] == separate['id'] for account in accounts), accounts

        # Remember fixture-only bytes and the marker key before the host reload.
        ua_bytes_before = Path(info['uaFile']).read_bytes()
        auth_before = json.loads(Path(info['authPath']).read_text(encoding='utf-8'))
        normal_slot = next(slot for slot, auth in auth_before.items()
                           if auth.get('metadata', {}).get('uaConnectionId') == connection['id'])
        normal_auth_before = auth_before[normal_slot]
        assert normal_auth_before['key'] == f"ua-pro:connection:{connection['id']}", normal_auth_before
        assert 'dummy-web-key' not in json.dumps(auth_before)

        # 9. Reload only this host with the same fixture home, then open the new management URL.
        reloaded = http_json(info['bridgeURL'] + '/reload', {}, timeout=90)
        assert reloaded['ok'] is True, reloaded
        new_management_url = reloaded['managementUrl']
        assert new_management_url != info['managementUrl']
        page.goto(new_management_url, wait_until='networkidle')
        expect(page.locator('#pro-shell')).to_have_attribute('data-ready', 'true')
        expect(page.locator('#pro-runtime')).to_have_text('Magpie 插件宿主')
        expect(page.locator('#host-sync')).to_be_visible()
        state = pro_state(new_management_url)
        assert state['application']['version'] == PLUGIN_VERSION, state['application']
        expect(page.locator('#pro-version')).to_have_text(PLUGIN_VERSION)
        assert len(state['connections']) == 2, state['connections']
        statuses = {item['connectionId']: item for item in state['runtime']['connections']}
        assert statuses[connection['id']]['status'] == 'registered', statuses[connection['id']]
        assert statuses[separate['id']]['status'] == 'registered', statuses[separate['id']]

        # 10. The real host now exposes the independent provider, and no retired profile provider.
        providers = http_json(info['bridgeURL'] + '/providers')
        accounts = http_json(info['bridgeURL'] + '/accounts')
        assert_bridge_shape(providers, accounts)
        assert set(provider_ids(providers)) == {'ua-pro', 'ua-pro-separate'}, providers
        separate_provider = provider_by_id(providers, 'ua-pro-separate')
        assert separate_provider['name'] == 'UA PRO · separate', separate_provider
        assert 'gpt-web-fixture' in normal_provider['models']
        for text in (json.dumps(providers), page.content()):
            assert 'ClaudeCodeProfile' not in text
            assert 'Claude Code Profile' not in text

        # 11. The UI registry is accurate after reload, not merely derived from old state.
        page.get_by_role('link', name='概览', exact=True).click()
        expect(page.locator('#overview-connections .overview-item')).to_have_count(2)
        rows = page.locator('#overview-connections .overview-item').all_inner_texts()
        for name in ('Web registered', 'Separate site'):
            row = next(text for text in rows if name in text)
            assert '已注册到宿主' in row, rows
            assert '需重载插件' not in row, rows

        # 12. Old fixture bytes and keys survive the reload; the new site gets only its marker.
        assert Path(info['uaFile']).read_bytes() == ua_bytes_before
        auth_after = json.loads(Path(info['authPath']).read_text(encoding='utf-8'))
        assert auth_after[normal_slot] == normal_auth_before
        separate_slot = next(slot for slot, auth in auth_after.items()
                             if auth.get('metadata', {}).get('uaConnectionId') == separate['id'])
        assert auth_after[separate_slot]['key'] == f"ua-pro:connection:{separate['id']}", auth_after[separate_slot]
        assert 'dummy-web-key' not in json.dumps(auth_after) and 'dummy-separate-key' not in json.dumps(auth_after)

        # 13. The old connection still makes a real host request after reload.
        probe = http_json(info['bridgeURL'] + '/probe', {'connectionId': connection['id'], 'model': 'gpt-web-fixture'}, timeout=45)
        assert probe['status'] == 200, probe

        body_text = page.locator('body').inner_text()
        assert 'dummy-web-key' not in body_text and 'dummy-separate-key' not in body_text
        assert not errors, errors
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), 'Horizontal page overflow'
        print(json.dumps({
            'engine': engine, 'width': width, 'pass': True,
            'checks': [
                'clean store 0 connections and 4 template versions across 3 templates', 'application version from plugin state matches package',
                'host mode and host-sync visible',
                'overview 管理连接 opens connections view', 'normal connection saved and registered to real host',
                'bridge providers contain ua-pro/gpt-web-fixture', 'bridge accounts contain connection marker without secrets',
                'host fetch probe returns upstream 200', 'overview shows 已注册到宿主',
                'independent site saved as reload-required', 'host sync still reports reload-required',
                'independent provider absent before reload', 'bridge reload reinitialises host and management URL',
                'real providers contain ua-pro-separate without ClaudeCodeProfile', 'UI reports both connections registered after reload',
                'uaFile bytes and existing auth slot preserved', 'old connection still probes 200 after reload',
                'no page errors, no key leak, no horizontal overflow',
            ],
        }), flush=True)
    except Exception:
        failed = True
        if page is not None:
            try:
                page.screenshot(path=str(taskdir / f'failure-{engine}-{width}.png'), full_page=True)
                print(page.locator('body').inner_text()[-9000:], file=sys.stderr)
            except Exception as diagnostics:
                print(f'diagnostics failed: {diagnostics}', file=sys.stderr)
        print('pageErrors: ' + json.dumps(errors), file=sys.stderr)
        print('consoleErrors: ' + json.dumps(console_errors[-20:]), file=sys.stderr)
        raise
    finally:
        try:
            if browser is not None:
                browser.close()
        except Exception:
            pass
        if info and child.poll() is None:
            try:
                http_json(info['bridgeURL'] + '/shutdown', {}, timeout=10)
            except Exception:
                pass
        try:
            child.wait(timeout=15)
        except subprocess.TimeoutExpired:
            child.terminate()
            try:
                child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait(timeout=5)
        if failed:
            stderr = child.stderr.read()
            if stderr:
                print('fixture stderr: ' + stderr[-6000:], file=sys.stderr)
        child.stdout.close()
        child.stderr.close()
        remove_tree(taskdir)


if __name__ == '__main__':
    if not HOST.is_file():
        raise SystemExit(f'real host not found: {HOST}')
    if not BUN.is_file():
        raise SystemExit(f'Bun not found: {BUN}')
    if not (PLUGIN_DIR / 'package.json').is_file():
        raise SystemExit(f'plugin candidate not found: {PLUGIN_DIR}')
    SCRATCH.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as playwright:
        for engine in sys.argv[1:] or ['chromium', 'webkit']:
            for width in (1440, 390):
                check(playwright, engine, width)