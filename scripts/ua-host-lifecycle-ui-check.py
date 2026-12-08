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
SCRATCH = ROOT / 'runtime' / 'scratch'
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))
BROWSER = r'C:\Users\11032\AppData\Local\ms-playwright\chromium-1248\chrome-win64\chrome.exe'


def http_json(url, data=None):
    request = urllib.request.Request(url, data=None if data is None else json.dumps(data).encode('utf-8'),
                                     headers={'content-type': 'application/json'}, method='GET' if data is None else 'POST')
    with OPENER.open(request, timeout=45) as response:
        return json.loads(response.read().decode('utf-8'))


def clean_env(home):
    env = {key: value for key, value in os.environ.items() if not key.startswith((
        'ANTHROPIC_', 'CLAUDE_', 'MAGPIE_', 'CODEX_', 'OPENAI_', 'XDG_', 'UA_PRO_'))}
    for key in ('NODE_OPTIONS', 'BUN_OPTIONS', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'NODE_USE_ENV_PROXY'):
        env.pop(key, None)
    env.update(HOME=str(home), USERPROFILE=str(home), APPDATA=str(home), LOCALAPPDATA=str(home),
               TMP=str(home), TEMP=str(home), TMPDIR=str(home), UA_HOST_UI_LIFECYCLE='1')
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


def run(width, retain):
    SCRATCH.mkdir(parents=True, exist_ok=True)
    task = Path(tempfile.mkdtemp(prefix=f'ua-lifecycle-ui-{width}-', dir=SCRATCH))
    home = task / 'home'
    home.mkdir()
    child = subprocess.Popen([shutil.which('node') or 'node', str(ROOT / 'scripts/ua-host-ui-fixture.mjs'), str(task)],
                             cwd=ROOT, env=clean_env(home), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                             text=True, encoding='utf-8', errors='replace')
    browser = None
    page = None
    info = None
    errors = []
    console_errors = []
    evidence = []
    success = False

    def observe(name):
        if page is None:
            return
        path = task / f'{len(evidence) + 1:02d}-{name}.png'
        text = page.locator('body').inner_text()
        page.screenshot(path=str(path), full_page=True)
        evidence.append(str(path))
        (task / f'{path.stem}.txt').write_text(text, encoding='utf-8')
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), f'page overflow: {name}'
        print(json.dumps({'observation': name, 'screenshot': str(path), 'text': text[-2000:]}, ensure_ascii=False), flush=True)

    try:
        line = child.stdout.readline()
        if not line:
            raise RuntimeError('Fixture did not start: ' + child.stderr.read())
        info = json.loads(line)
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(executable_path=BROWSER, headless=True)
            context = browser.new_context(viewport={'width': width, 'height': 1100}, reduced_motion='reduce', locale='zh-CN')
            context.route('**/*', lambda route: route.continue_() if route.request.url.startswith(('http://127.0.0.1:', 'data:')) else route.abort())
            page = context.new_page()
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.on('console', lambda message: console_errors.append(message.text) if message.type == 'error' else None)
            page.on('dialog', lambda dialog: dialog.accept())
            page.set_default_timeout(15000)
            page.goto(info['managementUrl'], wait_until='networkidle')
            expect(page.locator('#pro-shell')).to_have_attribute('data-ready', 'true')
            expect(page.locator('#overview-host-account-summary')).to_contain_text('宿主已保存账号 2 个')
            expect(page.locator('#overview-host-account-summary')).to_contain_text('WebUI 连接 1 个')
            expect(page.locator('#overview-host-account-attention')).to_contain_text('失效 WebUI 账号')
            observe('host-two-webui-one-explicit-stale-reference')

            page.get_by_role('button', name='移除失效宿主账号', exact=True).click()
            expect(page.locator('#overview-host-account-summary')).to_contain_text('宿主已保存账号 1 个')
            expect(page.locator('#overview-host-account-summary')).to_contain_text('全部已关联')
            expect(page.locator('#overview-host-account-attention')).to_be_hidden()
            observe('confirmed-stale-reference-removed')

            page.get_by_role('link', name='余额与签到').click()
            expect(page.locator('#account-new')).to_be_visible()
            observe('account-page-before-saving')
            page.get_by_role('button', name='添加账号', exact=True).click()
            expect(page.locator('#account-editor')).to_be_visible()
            observe('cookie-account-editor')
            page.get_by_label('账号名称', exact=True).fill('Cookie 余额账号')
            page.get_by_label('站点地址', exact=True).fill(info['baseURL'])
            page.get_by_label('用户 ID', exact=True).fill('7')
            page.get_by_label('余额查询凭据', exact=True).select_option('cookie')
            page.get_by_label('登录 Cookie', exact=True).fill('session=gui-cookie-fixture')
            observe('cookie-credentials-ready-to-save')
            page.get_by_role('button', name='保存账号', exact=True).click()
            expect(page.locator('#account-editor')).to_be_hidden()
            expect(page.locator('#account-list')).to_contain_text('Cookie 余额账号')
            observe('cookie-account-saved')
            page.get_by_role('button', name='刷新 Cookie 余额账号', exact=True).click()
            expect(page.locator('#account-list')).to_contain_text('8.25')
            observe('webui-cookie-balance-visible')

            page.get_by_role('link', name='在连接与模型选择对应签到账号', exact=True).click()
            expect(page.locator('#connection-list .conn-card')).to_have_count(1)
            observe('native-connection-before-binding')
            page.locator('#connection-list .conn-card').get_by_role('button', name='编辑', exact=True).click()
            expect(page.locator('#connection-form')).to_be_visible()
            observe('native-connection-editor')
            page.locator('#conn-site-account').select_option(label=f"Cookie 余额账号 · {info['baseURL']}")
            observe('connection-cookie-binding-selected')
            page.get_by_role('button', name='保存连接', exact=True).click()
            expect(page.locator('#pro-status')).to_contain_text('已保存并注册到宿主')
            expect(page.locator('#connection-list')).to_contain_text('Cookie 余额账号')
            observe('connection-cookie-binding-persisted')
            usage = http_json(info['bridgeURL'] + '/usage')
            assert len(usage['accounts']) == 1, usage
            assert usage['accounts'][0]['balance'] == '$8.25', usage
            assert usage['accounts'][0]['error'] == '', usage

            page.get_by_role('link', name='概览', exact=True).click()
            expect(page.locator('#overview-host-account-summary')).to_contain_text('全部已关联')
            observe('host-and-webui-aligned-before-reload')
            before = Path(info['uaFile']).read_bytes()
            reloaded = http_json(info['bridgeURL'] + '/reload', {})
            page.goto(reloaded['managementUrl'], wait_until='networkidle')
            expect(page.locator('#pro-shell')).to_have_attribute('data-ready', 'true')
            expect(page.locator('#overview-host-account-summary')).to_contain_text('宿主已保存账号 1 个')
            assert Path(info['uaFile']).read_bytes() == before
            assert http_json(info['bridgeURL'] + '/usage')['accounts'][0]['balance'] == '$8.25'
            observe('reload-retains-connection-cookie-and-host-balance')
            page.get_by_role('link', name='设置', exact=True).click()
            expect(page.locator('#pro-storage-path')).to_have_text(info['uaFile'])
            observe('actual-durable-storage-path')
            assert not errors, errors
            assert not console_errors, console_errors
            success = True
            print(json.dumps({'pass': True, 'width': width, 'taskdir': str(task), 'screenshots': evidence,
                              'hostBalance': '$8.25', 'pageErrors': errors, 'consoleErrors': console_errors}, ensure_ascii=False), flush=True)
            browser.close()
            browser = None
    except Exception:
        if page is not None:
            try:
                observe('failure')
            except Exception:
                pass
        print(json.dumps({'pass': False, 'width': width, 'taskdir': str(task), 'screenshots': evidence,
                          'pageErrors': errors, 'consoleErrors': console_errors}, ensure_ascii=False), file=sys.stderr, flush=True)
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
        if not retain:
            remove_tree(task)


if __name__ == '__main__':
    if '--help' in sys.argv:
        print('python -I scripts/ua-host-lifecycle-ui-check.py [--retain-evidence] [1440|390]')
    else:
        widths = [int(arg) for arg in sys.argv[1:] if arg.isdigit()] or [1440, 390]
        for width in widths:
            run(width, '--retain-evidence' in sys.argv)
