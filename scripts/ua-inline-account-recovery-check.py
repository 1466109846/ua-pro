import json
import os
import shutil
import subprocess
import sys
import tempfile
import urllib.request
from pathlib import Path
from urllib.parse import urljoin
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
SCRATCH = ROOT / 'runtime' / 'scratch'
BROWSER = r'C:\Users\11032\AppData\Local\ms-playwright\chromium-1248\chrome-win64\chrome.exe'
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def http_json(url, data=None):
    request = urllib.request.Request(url, data=None if data is None else json.dumps(data).encode(), headers={'content-type': 'application/json'})
    with OPENER.open(request, timeout=30) as response:
        return json.loads(response.read())


def run(width, failure='response'):
    SCRATCH.mkdir(parents=True, exist_ok=True)
    task = Path(tempfile.mkdtemp(prefix=f'ua-inline-recovery-{failure}-{width}-', dir=SCRATCH))
    home = task / 'home'
    env = {key: value for key, value in os.environ.items() if not key.upper().startswith(('ANTHROPIC_', 'CLAUDE_', 'CODEX_', 'OPENAI_', 'MAGPIE_', 'XDG_', 'UA_PRO_'))}
    for key in ('NODE_OPTIONS', 'BUN_OPTIONS', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'NODE_USE_ENV_PROXY'):
        env.pop(key, None)
    env.update(HOME=str(home), USERPROFILE=str(home), APPDATA=str(home), LOCALAPPDATA=str(home), TMP=str(home), TEMP=str(home), TMPDIR=str(home), UA_HOST_UI_INLINE='1')
    child = subprocess.Popen([shutil.which('node') or 'node', str(ROOT / 'scripts/ua-host-ui-fixture.mjs'), str(task)], cwd=ROOT, env=env,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding='utf-8', errors='replace')
    info = None
    browser = None
    errors = []
    expected_network_failure = 0
    page = None
    try:
        line = child.stdout.readline()
        if not line:
            raise RuntimeError(child.stderr.read())
        info = json.loads(line)
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(executable_path=BROWSER, headless=True)
            context = browser.new_context(viewport={'width': width, 'height': 1100}, locale='zh-CN', color_scheme='dark', reduced_motion='reduce')
            context.route('**/*', lambda route: route.continue_() if route.request.url.startswith(('http://127.0.0.1:', 'data:')) else route.abort())
            page = context.new_page()
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.on('dialog', lambda dialog: dialog.accept())
            page.set_default_timeout(15000)
            page.goto(info['managementUrl'], wait_until='networkidle')
            expect(page.locator('#pro-shell')).to_have_attribute('data-ready', 'true')
            page.get_by_role('link', name='连接与模型', exact=True).click()
            page.locator('#connection-new').click()
            page.locator('#conn-name').fill('恢复结果连接')
            page.locator('#conn-base').fill(info['baseURL'] + '/v1')
            page.locator('#conn-key').fill('sk-recovery-model-fixture')
            page.locator('#conn-models').fill('gpt-recovery-fixture')
            page.locator('#conn-binding').select_option('passthrough')
            page.locator('#conn-account-open').click()
            page.locator('#ca-user-id').fill('7')
            page.locator('#ca-credential').fill('session=inline-cookie-ui-fixture')
            dropped = []
            failed_requests = []

            def drop_response(route):
                if not dropped:
                    response = route.fetch()
                    assert response.status == 200
                    dropped.append(route.request.url)
                    route.abort('failed')
                else:
                    route.continue_()

            page.on('requestfailed', lambda request: failed_requests.append(request.url))
            if failure == 'response':
                page.route('**/api/pro/connection-accounts/save', drop_response)
            else:
                def drop_state(route):
                    if not dropped:
                        dropped.append(route.request.url)
                        route.abort('failed')
                    else:
                        route.continue_()
                page.route('**/api/pro/state', drop_state)
            page.locator('#ca-save').click()
            expect(page.locator('#ca-recover')).to_be_visible()
            expect(page.locator('#conn-account-error')).to_contain_text('原操作标识')
            expect(page.locator('#ca-save')).to_be_disabled()
            expect(page.locator('#ca-credential')).to_have_value('')
            accounts = http_json(urljoin(info['managementUrl'], 'api/accounts'))['accounts']
            assert len(accounts) == 1
            page.screenshot(path=str(task / '01-unknown-dialog-recover-visible.png'), full_page=True)
            (task / '01-unknown-dialog.txt').write_text(page.locator('body').inner_text(), encoding='utf-8')
            page.locator('#ca-recover').click()
            expect(page.locator('#conn-account-dialog')).to_be_hidden()
            expect(page.locator('#conn-site-account')).to_have_value(accounts[0]['id'])
            expect(page.locator('#conn-key')).to_have_value('sk-recovery-model-fixture')
            expect(page.locator('#conn-binding')).to_have_value('passthrough')
            expect(page.locator('#connection-form-state')).to_have_text('未保存')
            assert len(http_json(urljoin(info['managementUrl'], 'api/accounts'))['accounts']) == 1
            assert len(dropped) == 1
            assert len(failed_requests) == 1
            assert not errors, errors
            assert http_json(info['bridgeURL'] + '/requests')['paths'] == []
            page.screenshot(path=str(task / '02-original-result-selected-once.png'), full_page=True)
            (task / '02-recovered.txt').write_text(page.locator('body').inner_text(), encoding='utf-8')
            print(json.dumps({'pass': True, 'width': width, 'taskdir': str(task), 'accountCount': 1, 'droppedResponses': 1,
                              'screenshots': [str(task / '01-unknown-dialog-recover-visible.png'), str(task / '02-original-result-selected-once.png')],
                              'pageErrors': errors}, ensure_ascii=False), flush=True)
            browser.close()
            browser = None
    except Exception:
        if page:
            try:
                page.screenshot(path=str(task / 'failure.png'), full_page=True)
                print(page.locator('body').inner_text()[-6000:], file=sys.stderr)
            except Exception:
                pass
        print('Evidence: ' + str(task), file=sys.stderr)
        raise
    finally:
        if browser:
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
        child.stdout.close()
        child.stderr.close()


if __name__ == '__main__':
    failure = 'state' if '--state-failure' in sys.argv else 'response'
    for width in [int(arg) for arg in sys.argv[1:] if arg.isdigit()] or [1440, 390]:
        run(width, failure)
