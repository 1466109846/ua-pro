import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from urllib.parse import urljoin
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
SCRATCH = ROOT / 'runtime' / 'scratch'
BROWSERS = {
    'chromium': r'C:\Users\11032\AppData\Local\ms-playwright\chromium-1248\chrome-win64\chrome.exe',
    'webkit': r'C:\Users\11032\AppData\Local\ms-playwright\webkit-2311\Playwright.exe',
}


def check(playwright, engine, width):
    home = Path(tempfile.mkdtemp(prefix='ua-checkin-ui-', dir=SCRATCH))
    env = {key: value for key, value in os.environ.items() if not key.startswith(('ANTHROPIC_', 'CLAUDE_', 'MAGPIE_', 'CODEX_', 'OPENAI_', 'XDG_', 'UA_PRO_')) and key not in ('NODE_OPTIONS', 'BUN_OPTIONS')}
    env.update(HOME=str(home), USERPROFILE=str(home), APPDATA=str(home / 'appdata'), LOCALAPPDATA=str(home / 'local'), TMP=str(home), TEMP=str(home), TMPDIR=str(home), XDG_CONFIG_HOME=str(home / 'config'), XDG_CACHE_HOME=str(home / 'cache'), UA_PRO_FILE=str(home / 'ua-pro.json'), MAGPIE_CLAUDE_PROFILE_FILE=str(home / 'profile.json'))
    child = subprocess.Popen([os.environ.get('UA_UI_RUNTIME', 'node'), str(ROOT / 'scripts/ua-checkin-ui-fixture.mjs'), str(home)], cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding='utf-8')
    browser = None
    info = None
    try:
        info = json.loads(child.stdout.readline())
        browser = getattr(playwright, engine).launch(executable_path=BROWSERS[engine], headless=True)
        context = browser.new_context(viewport={'width': width, 'height': 950}, reduced_motion='reduce')
        page = context.new_page()
        page.set_default_timeout(10000)
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.on('dialog', lambda dialog: dialog.accept())
        stats = lambda: context.request.get(info['baseURL'] + '/fixture-stats').json()
        accounts = lambda: context.request.get(urljoin(info['url'], 'api/accounts')).json()['accounts']
        state = lambda: context.request.get(urljoin(info['url'], 'api/pro/state')).json()
        page.goto(urljoin(info['url'], 'accounts'), wait_until='networkidle')
        expect(page.locator('#accounts-status')).to_contain_text('尚未添加')
        page.click('#account-new')
        page.fill('#account-name', 'Cookie fixture')
        page.fill('#site-url', info['baseURL'])
        page.fill('#user-id', '1')
        page.select_option('#auth-mode', 'cookie')
        page.fill('#account-cookie', 'session=cookie-fixture')
        page.check('#schedule-enabled')
        page.fill('#schedule-time', '23:59')
        page.fill('#schedule-timezone', 'UTC')
        page.click('#account-save')
        expect(page.locator('#account-list')).to_contain_text('Cookie fixture')
        assert stats()['checkin'] == 0 and stats()['login'] == 0 and stats()['self'] == 0
        cookie_account = accounts()[0]
        assert cookie_account['cookie'] == '' and cookie_account['secrets']['cookie']
        page.get_by_role('button', name='刷新 Cookie fixture', exact=True).click()
        expect(page.locator('#account-list')).to_contain_text('9.00 USD')
        page.get_by_role('button', name='签到 Cookie fixture', exact=True).click()
        expect(page.locator('#account-list')).to_contain_text('已签到')
        assert stats()['checkin'] == 1 and stats()['login'] == 0
        page.get_by_role('button', name='签到 Cookie fixture', exact=True).click()
        expect(page.locator('#account-list')).to_contain_text('今日已签到')
        assert stats()['checkin'] == 1
        page.click('#account-new')
        page.select_option('#site-type', 'agentrouter')
        expect(page.locator('#agentrouter-fields')).to_be_visible()
        assert not page.locator('#user-id').evaluate('(node) => node.required')
        page.fill('#account-name', 'Agent fixture')
        page.fill('#site-url', info['baseURL'])
        page.select_option('#auth-mode', 'cookie')
        page.fill('#agent-username', 'fixture-agent')
        page.fill('#agent-password', 'fixture-password')
        page.check('#schedule-enabled')
        page.fill('#schedule-time', '09:30')
        page.fill('#schedule-timezone', 'Asia/Shanghai')
        page.click('#account-save')
        expect(page.locator('#account-list')).to_contain_text('Agent fixture')
        assert stats()['login'] == 0
        page.get_by_role('button', name='编辑 Agent fixture', exact=True).click()
        expect(page.locator('#agent-password')).to_have_value('')
        expect(page.locator('#agent-password-state')).to_contain_text('已保存')
        page.press('#agent-username', 'Escape')
        expect(page.locator('#account-editor')).not_to_be_visible()
        page.get_by_role('button', name='签到 Agent fixture', exact=True).click()
        expect(page.locator('#account-list')).to_contain_text('已签到')
        assert stats()['login'] == 1
        agent_account = next(account for account in accounts() if account['name'] == 'Agent fixture')
        assert agent_account['userId'] == '2' and agent_account['cookie'] == '' and agent_account['password'] == ''
        assert agent_account['secrets']['cookie'] and agent_account['secrets']['password']
        page.get_by_role('button', name='刷新 Agent fixture', exact=True).click()
        expect(page.locator('#account-list')).to_contain_text('15.00 USD')
        assert stats()['login'] == 1
        page.get_by_role('button', name='签到 Agent fixture', exact=True).click()
        expect(page.locator('#checkin-all')).to_be_enabled()
        page.wait_for_load_state('networkidle')
        assert stats()['login'] == 1
        page.goto(urljoin(info['url'], 'pro') + '#connections', wait_until='networkidle')
        expect(page.locator('#pro-shell')).to_have_attribute('data-ready', 'true')
        page.click('#connection-new')
        page.fill('#conn-name', 'Bound key fixture')
        page.fill('#conn-base', info['baseURL'] + '/v1')
        page.fill('#conn-key', 'sk-browser-fixture')
        page.fill('#conn-models', 'gpt-fixture')
        page.select_option('#conn-site-account', agent_account['id'])
        page.click('#connection-save')
        expect(page.locator('#connection-list')).to_contain_text('Bound key fixture')
        expect(page.locator('#connection-list')).to_contain_text('Agent fixture')
        saved = state()['connections'][0]
        assert saved['newApiAccountId'] == agent_account['id'] and saved['auth']['key'] == ''
        page.click('#conn-model-fetch')
        expect(page.locator('#conn-model-status')).to_contain_text('已获取 1 个模型')
        assert stats()['cookieOnModels'] == 0 and stats()['login'] == 1
        page.fill('#conn-base', info['baseURL'] + '/other')
        expect(page.locator('#conn-site-account')).to_have_value(agent_account['id'])
        expect(page.locator('#conn-site-account-hint')).to_contain_text('失效')
        page.fill('#conn-base', info['baseURL'] + '/v1')
        expect(page.locator('#conn-site-account')).to_have_value(agent_account['id'])
        assert not page.evaluate('document.documentElement.scrollWidth > window.innerWidth'), 'page horizontally overflows'
        page.screenshot(path=str(home / 'binding.png'), full_page=True)
        page.click('#connection-cancel')
        context.request.post(urljoin(info['url'], 'api/accounts/remove'), headers={'Origin': info['url'].split('/')[0] + '//' + info['url'].split('/')[2]}, data={'id': agent_account['id']})
        page.click('#pro-reload')
        page.locator('#connection-list').get_by_role('button', name='编辑', exact=True).click()
        expect(page.locator('#conn-site-account')).to_have_value(agent_account['id'])
        expect(page.locator('#conn-site-account-hint')).to_contain_text('失效')
        assert not errors, errors
        assert stats()['login'] == 1 and stats()['checkin'] == 1
        print(f'PASS {engine} {width}: Cookie/login/manual/schedule/secret/binding/deleted-account flows')
        context.request.post(urljoin(info['url'], 'api/cancel'), headers={'Origin': info['url'].split('/')[0] + '//' + info['url'].split('/')[2]}, data={})
    finally:
        if browser:
            browser.close()
        if child.poll() is None:
            child.terminate()
            try:
                child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait(timeout=5)
        if child.returncode not in (0, None, 1, -15):
            print(child.stderr.read())
        shutil.rmtree(home)


if __name__ == '__main__':
    SCRATCH.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as playwright:
        for engine in BROWSERS:
            for width in (1440, 390):
                check(playwright, engine, width)
