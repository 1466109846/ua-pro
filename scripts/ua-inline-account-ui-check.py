#!/usr/bin/env python3
"""Browser acceptance for the inline site-account helper in the UA PRO connection form.

Run with an isolated interpreter, for example:

    python -I -X utf8 -B scripts/ua-inline-account-ui-check.py [--retain-evidence] [1440 390]

The fixture starts the real Bun plugin host on loopback, a loopback mock upstream,
and a loopback bridge. There is no real Magpie installation, no real credential and
no external network. The fixture host is not the Magpie Go GUI; it only supplies the
same plugin host contract used by this repository's host acceptance tests.

Only runtime/scratch is written. The browser context is fresh per case, headless,
dark (prefers-color-scheme), and routes every non-loopback request to abort.
"""

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
SCRATCH = ROOT / 'runtime' / 'scratch'
FIXTURE = ROOT / 'scripts' / 'ua-host-ui-fixture.mjs'
BROWSER = r'C:\Users\11032\AppData\Local\ms-playwright\chromium-1248\chrome-win64\chrome.exe'
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))

COOKIE = 'session=inline-cookie-ui-fixture'
PAT = 'pat-inline-ui-fixture'
MODEL = 'claude-inline-ui-fixture'
KEY = 'sk-inline-ui-fixture'
KEY_ONLY = 'sk-key-only-inline-fixture'
ACCOUNT_BUTTON = '在此添加 Cookie / 令牌（可选）'
SAVE_ACCOUNT_BUTTON = '仅创建站点账号'
ACCOUNT_SAVE_PATH = '/api/pro/connection-accounts/save'


def http_json(url, payload=None, method=None):
    data = None
    headers = {'accept': 'application/json'}
    if payload is not None:
        data = json.dumps(payload).encode('utf-8')
        headers['content-type'] = 'application/json'
    request = urllib.request.Request(url, data=data, headers=headers,
                                     method=method or ('POST' if payload is not None else 'GET'))
    with OPENER.open(request, timeout=45) as response:
        return json.loads(response.read().decode('utf-8'))


def clean_env(home):
    env = {key: value for key, value in os.environ.items() if not key.startswith((
        'ANTHROPIC_', 'CLAUDE_', 'MAGPIE_', 'CODEX_', 'OPENAI_', 'XDG_', 'UA_PRO_'))}
    for key in ('NODE_OPTIONS', 'BUN_OPTIONS', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
                'NO_PROXY', 'NODE_USE_ENV_PROXY', 'UA_HOST_UI_LIFECYCLE', 'UA_HOST_UI_INLINE'):
        env.pop(key, None)
    env.update(HOME=str(home), USERPROFILE=str(home), APPDATA=str(home), LOCALAPPDATA=str(home),
               TMP=str(home), TEMP=str(home), TMPDIR=str(home), NO_PROXY='*',
               UA_HOST_UI_INLINE='1')
    return env


def remove_tree(path):
    if path.is_symlink():
        raise RuntimeError('Refuse to clean a linked test folder')
    for _ in range(20):
        try:
            shutil.rmtree(path)
            return
        except FileNotFoundError:
            return
        except PermissionError:
            time.sleep(0.25)
    shutil.rmtree(path)


def management_api_base(url):
    """managementUrl points at .../<token>/pro; API routes live one level above it."""
    parts = urlsplit(url)
    path = parts.path.rstrip('/')
    segment = path.rsplit('/', 1)[-1]
    if segment in ('pro', 'accounts'):
        path = path[:-(len(segment) + 1)] + '/'
    elif not path.endswith('/'):
        path += '/'
    return urlunsplit((parts.scheme, parts.netloc, path, '', ''))


def read_state(info):
    return http_json(info['apiBase'] + 'api/pro/state')


def read_accounts(info):
    return http_json(info['apiBase'] + 'api/accounts')


def bridge_paths(info):
    payload = http_json(info['bridgeURL'] + '/requests')
    paths = payload.get('paths')
    assert isinstance(paths, list), payload
    return [entry.get('path', '') for entry in paths]


def bridge_accounts(info):
    payload = http_json(info['bridgeURL'] + '/accounts')
    assert isinstance(payload, list), payload
    return [entry for entry in payload if isinstance(entry, dict)]


def wait_until(label, function, timeout=20):
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        try:
            value = function()
            if value:
                return value
            last = value
        except Exception as exception:  # The management server may not be listening yet.
            last = exception
        time.sleep(0.2)
    raise AssertionError(f'等待超时：{label}；最后一次结果：{last!r}')


def assert_secret_absent(value, secrets, label):
    blob = json.dumps(value, ensure_ascii=False) if not isinstance(value, str) else value
    for secret in secrets:
        assert secret not in blob, f'{label} 泄露了敏感值 {secret!r}'


def assert_no_auth_network(paths):
    bad = [path for path in paths
           if path.startswith('/api/user/login') or path.startswith('/api/user/checkin')]
    assert not bad, f'账号保存/连接保存不应发送登录或签到请求：{bad}'
    assert not [path for path in paths if path.endswith('/models')], f'未点击获取模型却出现了模型请求：{paths}'


def assert_only_usage_network(paths):
    assert_no_auth_network(paths)
    unexpected = [path for path in paths if path != '/api/user/self']
    assert not unexpected, f'除明确的余额读取外出现了站点请求：{paths}'


def observe(page, task, evidence, name):
    path = task / f'{len(evidence) + 1:02d}-{name}.png'
    text = page.locator('body').inner_text()
    page.screenshot(path=str(path), full_page=True)
    evidence.append(str(path))
    (task / f'{path.stem}.txt').write_text(text, encoding='utf-8')
    no_overflow = page.evaluate('() => document.documentElement.scrollWidth <= window.innerWidth + 1')
    assert no_overflow, f'页面出现横向溢出：{name}'
    print(json.dumps({'observation': name, 'screenshot': str(path), 'text': text[-2000:]},
                     ensure_ascii=False), flush=True)


def fill_connection_draft(page, info, name, key, binding='passthrough'):
    page.get_by_role('link', name='连接与模型', exact=True).click()
    expect(page.locator('#view-connections')).to_be_visible()
    page.locator('#connection-new').click()
    expect(page.locator('#connection-form')).to_be_visible()
    page.locator('#conn-name').fill(name)
    page.locator('#conn-base').fill(info['baseURL'] + '/v1')
    page.locator('#conn-key').fill(key)
    page.locator('#conn-models').fill(MODEL)
    page.locator('#conn-protocol').select_option('anthropic')
    api_path = page.locator('[data-api-path="anthropic"]')
    if not api_path.is_visible():
        page.get_by_text('自定义协议根路径', exact=True).click()
    expect(api_path).to_be_visible()
    api_path.fill('/v1')
    page.locator('#conn-binding').select_option(binding)
    expect(page.locator('#conn-binding')).to_have_value(binding)
    expect(page.locator('#connection-form-state')).to_have_text('未保存')


def open_inline_account(page):
    button = page.locator('#conn-account-open')
    expect(button).to_be_visible()
    expect(button).to_contain_text(ACCOUNT_BUTTON)
    button.click()
    expect(page.locator('#conn-account-dialog')).to_be_visible()
    expect(page.locator('#conn-account-form')).to_be_visible()
    expect(page.locator('#ca-recover')).to_be_hidden()


def assert_inline_prefill(page, info, name):
    expect(page.locator('#ca-name')).to_have_value(name)
    expect(page.locator('#ca-site')).to_have_value(info['baseURL'])
    assert page.locator('#ca-site').get_attribute('readonly') is not None, '站点地址应为只读预填'
    expect(page.locator('#ca-site-type')).to_have_value('newapi')
    expect(page.locator('#ca-user-id')).to_have_value('')
    expect(page.locator('#ca-auth-mode')).to_have_value('cookie')
    expect(page.locator('#ca-credential')).to_have_value('')
    expect(page.locator('#ca-agentrouter-fields')).to_be_hidden()
    expect(page.locator('#conn-account-error')).to_have_text('')


def assert_connection_draft(page, info, name, key, check_binding=True):
    expect(page.locator('#conn-name')).to_have_value(name)
    expect(page.locator('#conn-base')).to_have_value(info['baseURL'] + '/v1')
    expect(page.locator('#conn-key')).to_have_value(key)
    expect(page.locator('#conn-models')).to_have_value(MODEL)
    expect(page.locator('#conn-protocol')).to_have_value('anthropic')
    expect(page.locator('[data-api-path="anthropic"]')).to_have_value('/v1')
    if check_binding:
        expect(page.locator('#conn-binding')).to_have_value('passthrough')


def cancel_dialog_with_confirmation(page, dialogs, use_escape):
    before = len(dialogs)
    if use_escape:
        page.keyboard.press('Escape')
    else:
        page.locator('#ca-cancel').click()
    expect(page.locator('#conn-account-dialog')).to_be_hidden()
    wait_until('站点账号脏草稿确认', lambda: len(dialogs) > before)
    messages = dialogs[before:]
    assert any('站点账号草稿尚未保存' in message for message in messages), messages


def save_inline_account(page, info, name, user_id, auth_mode, credential, expected_count):
    page.locator('#ca-name').fill(name)
    page.locator('#ca-site-type').select_option('newapi')
    page.locator('#ca-user-id').fill(user_id)
    page.locator('#ca-auth-mode').select_option(auth_mode)
    expect(page.locator('#ca-credential-label')).to_have_text(
        '系统访问令牌' if auth_mode == 'token' else 'Cookie')
    page.locator('#ca-credential').fill(credential)
    expect(page.locator('#ca-save')).to_contain_text(SAVE_ACCOUNT_BUTTON)
    page.locator('#ca-save').click()
    expect(page.locator('#conn-account-dialog')).to_be_hidden()
    expect(page.locator('#conn-account-error')).to_have_text('')

    accounts_payload = wait_until(
        f'站点账号数量 {expected_count}',
        lambda: (lambda payload: payload if len(payload.get('accounts', [])) == expected_count else None)(read_accounts(info)))
    account = next(item for item in accounts_payload['accounts'] if item.get('name') == name)
    expect(page.locator('#conn-site-account')).to_have_value(account['id'])
    option = page.locator('#conn-site-account option').filter(has_text=name)
    expect(option).to_have_count(1)
    expect(option).to_have_attribute('value', account['id'])
    expect(page.locator('#connection-form-state')).to_have_text('未保存')
    expect(page.locator('#connection-form-status')).to_contain_text('账号已保存')
    return account


def save_connection(page, info, name, expected_account_id=None):
    before = read_state(info)
    previous = next((item for item in before.get('connections', []) if item.get('name') == name), None)

    def saved():
        current = read_state(info)
        item = next((row for row in current.get('connections', []) if row.get('name') == name), None)
        if not item:
            return None
        if previous is not None and item.get('revision') == previous.get('revision'):
            return None
        if expected_account_id is not None and item.get('newApiAccountId') != expected_account_id:
            return None
        return current

    page.locator('#connection-save').click()
    state = wait_until('连接保存到本地', saved)
    expect(page.locator('#pro-status')).to_contain_text('已保存')
    expect(page.locator('#connection-list')).to_contain_text(name)
    return state


def navigate_to_accounts(page):
    link = page.locator('a[data-leave="accounts"]').first
    expect(link).to_be_visible()
    link.click()
    expect(page.locator('#accounts-shell')).to_be_visible()
    return link


def assert_account_rows(page, expected_names):
    expect(page.locator('#account-list tr')).to_have_count(len(expected_names))
    rows = page.locator('#account-list tr').all_inner_texts()
    for name in expected_names:
        assert sum(name in row for row in rows) == 1, f'账号列表应恰好出现一次 {name}：{rows}'
    expect(page.locator('#account-editor')).to_be_hidden()


def return_to_connections(page):
    link = page.locator('#accounts-connections-link')
    expect(link).to_be_visible()
    link.click()
    expect(page.locator('#pro-shell')).to_have_attribute('data-ready', 'true')
    expect(page.locator('#view-connections')).to_be_visible()


def run_case(width, case, retain, host_path=None, bun=None, plugin_root=None):
    SCRATCH.mkdir(parents=True, exist_ok=True)
    task = Path(tempfile.mkdtemp(prefix=f'ua-inline-{case}-{width}-', dir=SCRATCH))
    home = task / 'home'
    fixture_args = [shutil.which('node') or 'node', str(FIXTURE), str(task)]
    if host_path:
        fixture_args.append(host_path)
    if bun:
        if not host_path:
            raise RuntimeError('--bun 需要同时提供 --host-path')
        fixture_args.append(bun)
    if plugin_root:
        if not host_path or not bun:
            raise RuntimeError('--plugin-root 需要同时提供 --host-path 和 --bun')
        fixture_args.append(plugin_root)
    child = subprocess.Popen(fixture_args, cwd=ROOT, env=clean_env(home),
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                             text=True, encoding='utf-8', errors='replace')
    browser = None
    page = None
    info = None
    errors = []
    console_errors = []
    dialogs = []
    account_save_posts = []
    evidence = []
    success = False

    try:
        line = child.stdout.readline()
        if not line:
            raise RuntimeError('Fixture 未启动：' + child.stderr.read())
        info = json.loads(line)
        info['apiBase'] = management_api_base(info['managementUrl'])
        assert Path(info['uaFile']).parent == home or str(info['uaFile']).startswith(str(home)), info

        with sync_playwright() as playwright:
            executable = os.environ.get('UA_CHECK_CHROMIUM') or BROWSER
            launch_options = {'headless': True}
            if Path(executable).exists():
                launch_options['executable_path'] = executable
            browser = playwright.chromium.launch(**launch_options)
            context = browser.new_context(viewport={'width': width, 'height': 1100},
                                          color_scheme='dark', reduced_motion='reduce', locale='zh-CN')
            context.route('**/*', lambda route: route.continue_()
                          if route.request.url.startswith(('http://127.0.0.1:', 'http://localhost:',
                                                           'http://[::1]:', 'data:'))
                          else route.abort())

            def on_dialog(dialog):
                dialogs.append(dialog.message)
                dialog.accept()

            def on_request(request):
                if request.method == 'POST' and ACCOUNT_SAVE_PATH in request.url:
                    account_save_posts.append(request.url)

            page = context.new_page()
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.on('console', lambda message: console_errors.append(message.text)
                    if message.type == 'error' else None)
            page.on('dialog', on_dialog)
            page.on('request', on_request)
            page.set_default_timeout(15000)

            page.goto(info['managementUrl'], wait_until='networkidle')
            expect(page.locator('#pro-shell')).to_have_attribute('data-ready', 'true')

            if case == 'key-only':
                initial = read_state(info)
                assert initial.get('connections') == [] and initial.get('siteAccounts') == [], initial
                fill_connection_draft(page, info, '仅 Key 连接', KEY_ONLY)
                expect(page.locator('#conn-account-dialog')).to_be_hidden()
                observe(page, task, evidence, 'keyonly-draft-no-account')
                save_connection(page, info, '仅 Key 连接')
                state = read_state(info)
                accounts_payload = read_accounts(info)
                assert accounts_payload.get('accounts') == [], accounts_payload
                assert state.get('siteAccounts') == [], state
                connection = state['connections'][0]
                assert connection.get('newApiAccountId', '') == '', connection
                assert connection['auth']['mode'] == 'api-key', connection['auth']
                assert connection['secrets']['key'] is True, connection['secrets']
                host_accounts = wait_until('宿主账号 1 个', lambda: (lambda rows: rows if len(rows) == 1 else None)(bridge_accounts(info)))
                assert host_accounts[0]['name'] == '仅 Key 连接', host_accounts
                assert bridge_paths(info) == [], bridge_paths(info)
                assert sum(1 for url in account_save_posts if ACCOUNT_SAVE_PATH in url) == 0
                assert_secret_absent(state, (KEY_ONLY,), '管理 state')
                observe(page, task, evidence, 'keyonly-saved-without-cookie')
            elif case == 'inline':
                initial = read_state(info)
                assert initial.get('connections') == [] and initial.get('siteAccounts') == [], initial
                observe(page, task, evidence, 'fresh-empty')

                fill_connection_draft(page, info, '内联账号连接', KEY)
                observe(page, task, evidence, 'connection-draft-filled')
                assert bridge_paths(info) == [], '填写连接草稿时不应发生站点网络请求'

                open_inline_account(page)
                assert_inline_prefill(page, info, '内联账号连接')
                observe(page, task, evidence, 'dialogprefill')

                page.locator('#ca-credential').fill('session=dirty-draft-not-saved')
                cancel_dialog_with_confirmation(page, dialogs, use_escape=False)
                assert read_accounts(info).get('accounts') == []
                assert_connection_draft(page, info, '内联账号连接', KEY)
                observe(page, task, evidence, 'keydraft-preserved')

                open_inline_account(page)
                assert_inline_prefill(page, info, '内联账号连接')
                page.locator('#ca-credential').fill('session=dirty-draft-not-saved')
                cancel_dialog_with_confirmation(page, dialogs, use_escape=True)
                assert read_accounts(info).get('accounts') == []
                assert_connection_draft(page, info, '内联账号连接', KEY)
                observe(page, task, evidence, 'keydraft-preserved-after-escape')

                open_inline_account(page)
                expect(page.locator('#ca-user-id')).to_have_value('')
                posts_before = len(account_save_posts)
                page.locator('#ca-save').click()
                expect(page.locator('#conn-account-error')).to_contain_text('用户 ID')
                expect(page.locator('#conn-account-error')).to_contain_text('Cookie')
                expect(page.locator('#ca-user-id')).to_have_attribute('aria-invalid', 'true')
                expect(page.locator('#conn-account-dialog')).to_be_visible()
                time.sleep(0.4)
                assert len(account_save_posts) == posts_before, '字段错误时不应发送账号保存请求'
                assert read_accounts(info).get('accounts') == []
                assert bridge_paths(info) == [], '字段错误时不应发生站点网络请求'
                observe(page, task, evidence, 'field-error')

                cookie_account = save_inline_account(page, info, '内联账号连接', '7', 'cookie', COOKIE, 1)
                state = read_state(info)
                assert state.get('connections') == [], '创建账号不应保存连接'
                assert len(state.get('siteAccounts', [])) == 1, state
                assert_connection_draft(page, info, '内联账号连接', KEY)
                assert bridge_paths(info) == [], '仅创建站点账号不应发生站点网络请求'
                assert len(account_save_posts) == 1, account_save_posts
                assert_secret_absent(read_accounts(info), (COOKIE,), '账号接口')
                observe(page, task, evidence, 'selected')

                state = save_connection(page, info, '内联账号连接',
                                        expected_account_id=cookie_account['id'])
                connection = state['connections'][0]
                assert connection.get('newApiAccountId') == cookie_account['id'], connection
                assert connection.get('baseURL') == info['baseURL'] + '/v1', connection
                assert connection.get('protocol') == 'anthropic', connection
                assert MODEL in connection.get('models', []), connection
                assert connection.get('apiPaths', {}).get('anthropic') == '/v1', connection
                assert (connection.get('binding') or {}).get('mode') == 'passthrough', connection
                assert connection['secrets']['key'] is True, connection['secrets']
                assert len(state.get('siteAccounts', [])) == 1, state
                assert bridge_paths(info) == [], '保存连接不应发生站点网络请求'

                usage = http_json(info['bridgeURL'] + '/usage')
                rows = usage.get('accounts', [])
                assert len(rows) == 1, usage
                assert rows[0].get('name') == '内联账号连接', usage
                assert rows[0].get('balance') == '$8.25', usage
                assert rows[0].get('error', '') == '', usage
                assert_only_usage_network(bridge_paths(info))
                assert_secret_absent(usage, (KEY, COOKIE, PAT), 'bridge usage')
                assert_secret_absent(state, (KEY, COOKIE, PAT), '管理 state')
                host_accounts = wait_until('宿主账号 1 个', lambda: (lambda data: data if len(data) == 1 else None)(bridge_accounts(info)))
                assert host_accounts[0]['name'] == '内联账号连接', host_accounts
                assert len({(item['name'], item['uaConnectionId']) for item in host_accounts}) == 1, host_accounts
                observe(page, task, evidence, 'hostconsistent')

                navigate_to_accounts(page)
                assert_account_rows(page, ['内联账号连接'])
                assert_secret_absent(page.locator('body').inner_text(), (KEY, COOKIE, PAT), '独立账号页')
                assert_secret_absent(read_accounts(info), (KEY, COOKIE, PAT), '账号接口')
                observe(page, task, evidence, 'independentrow')

                return_to_connections(page)
                card = page.locator('#connection-list .conn-card').filter(has_text='内联账号连接').first
                card.get_by_role('button', name='编辑', exact=True).click()
                expect(page.locator('#connection-form')).to_be_visible()
                expect(page.locator('#conn-key')).to_have_value('')
                expect(page.locator('#conn-secret-state')).to_contain_text('已有凭据')
                expect(page.locator('#conn-binding-field')).to_be_hidden()
                expect(page.locator('#conn-binding-note')).to_be_visible()
                expect(page.locator('#conn-site-account')).to_have_value(cookie_account['id'])
                existing_state = read_state(info)
                assert existing_state['connections'][0]['secrets']['key'] is True, existing_state
                observe(page, task, evidence, 'existing-connection-secret-kept')

                open_inline_account(page)
                assert_inline_prefill(page, info, '内联账号连接')
                token_account = save_inline_account(page, info, '令牌内联账号', '7', 'token', PAT, 2)
                state = read_state(info)
                assert len(state.get('connections', [])) == 1, state
                assert state['connections'][0].get('newApiAccountId') == cookie_account['id'], state
                assert state['connections'][0]['secrets']['key'] is True, state['connections'][0]
                assert (state['connections'][0].get('binding') or {}).get('mode') == 'passthrough', state
                assert_connection_draft(page, info, '内联账号连接', '', check_binding=False)
                assert bridge_paths(info) == ['/api/user/self'], '新增令牌账号不应触发登录/签到'
                assert len(account_save_posts) == 2, account_save_posts
                observe(page, task, evidence, 'token-selected-connection-unsaved')

                state = save_connection(page, info, '内联账号连接',
                                        expected_account_id=token_account['id'])
                connection = state['connections'][0]
                assert connection.get('newApiAccountId') == token_account['id'], connection
                assert connection['secrets']['key'] is True, connection['secrets']
                assert (connection.get('binding') or {}).get('mode') == 'passthrough', connection
                assert connection.get('protocol') == 'anthropic', connection
                assert connection.get('apiPaths', {}).get('anthropic') == '/v1', connection
                assert MODEL in connection.get('models', []), connection
                assert len(state.get('siteAccounts', [])) == 2, state

                usage = http_json(info['bridgeURL'] + '/usage')
                rows = usage.get('accounts', [])
                assert len(rows) == 1, usage
                assert rows[0].get('name') == '内联账号连接', usage
                assert rows[0].get('balance') == '$8.25', usage
                assert rows[0].get('error', '') == '', usage
                assert_only_usage_network(bridge_paths(info))
                assert bridge_paths(info).count('/api/user/self') == 2, bridge_paths(info)
                assert_secret_absent(usage, (KEY, COOKIE, PAT), 'bridge usage')
                host_accounts = bridge_accounts(info)
                assert len(host_accounts) == 1, host_accounts
                assert len({(item['name'], item['uaConnectionId']) for item in host_accounts}) == 1, host_accounts
                observe(page, task, evidence, 'hostconsistent-after-token')

                navigate_to_accounts(page)
                assert_account_rows(page, ['内联账号连接', '令牌内联账号'])
                assert_secret_absent(page.locator('body').inner_text(), (KEY, COOKIE, PAT), '独立账号页')
                accounts_payload = read_accounts(info)
                assert len(accounts_payload.get('accounts', [])) == 2, accounts_payload
                modes = {item['name']: item.get('authMode') for item in accounts_payload['accounts']}
                assert modes.get('内联账号连接') == 'cookie', modes
                assert modes.get('令牌内联账号') == 'token', modes
                assert_secret_absent(accounts_payload, (KEY, COOKIE, PAT), '账号接口')
                observe(page, task, evidence, 'independentrows-token')
            else:
                raise AssertionError(f'未知用例：{case}')

            assert not errors, errors
            assert not console_errors, console_errors
            success = True
            print(json.dumps({'pass': True, 'case': case, 'width': width, 'taskdir': str(task),
                              'screenshots': evidence, 'pageErrors': errors,
                              'consoleErrors': console_errors,
                              'note': 'fixture 使用真实 Bun 插件 host（loopback），不代表 Magpie Go GUI'},
                             ensure_ascii=False), flush=True)
            context.close()
            browser.close()
            browser = None
    except Exception:
        if page is not None:
            try:
                observe(page, task, evidence, 'failure')
            except Exception:
                pass
        print(json.dumps({'pass': False, 'case': case, 'width': width, 'taskdir': str(task),
                          'screenshots': evidence, 'pageErrors': errors,
                          'consoleErrors': console_errors}, ensure_ascii=False),
              file=sys.stderr, flush=True)
        raise
    finally:
        if browser is not None:
            try:
                browser.close()
            except Exception:
                pass
        if info and child.poll() is None:
            try:
                http_json(info['bridgeURL'] + '/shutdown', {})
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
        if not success:
            print(child.stderr.read()[-6000:], file=sys.stderr)
        child.stdout.close()
        child.stderr.close()
        if not retain and success:
            remove_tree(task)


def main():
    parser = argparse.ArgumentParser(
        description='UA PRO 内联站点账号浏览器验收（loopback、隔离 HOME、fresh headless）')
    parser.add_argument('widths', nargs='*', type=int, default=[1440, 390])
    parser.add_argument('--retain-evidence', action='store_true')
    parser.add_argument('--host-path')
    parser.add_argument('--bun')
    parser.add_argument('--plugin-root')
    args = parser.parse_args()
    if not sys.flags.isolated:
        raise SystemExit('必须使用 python -I -X utf8 -B 运行本脚本')
    widths = args.widths or [1440, 390]
    if any(width <= 0 for width in widths):
        raise SystemExit('视口宽度必须为正整数')
    for width in widths:
        run_case(width, 'key-only', args.retain_evidence, args.host_path, args.bun, args.plugin_root)
        run_case(width, 'inline', args.retain_evidence, args.host_path, args.bun, args.plugin_root)
    print(json.dumps({'pass': True, 'widths': widths}, ensure_ascii=False), flush=True)


if __name__ == '__main__':
    main()