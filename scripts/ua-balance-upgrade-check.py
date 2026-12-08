import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from urllib.parse import urljoin, urlsplit
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
SCRATCH = ROOT / 'runtime' / 'scratch'
BROWSERS = {
    'chromium': r'C:\Users\11032\AppData\Local\ms-playwright\chromium-1248\chrome-win64\chrome.exe',
    'webkit': r'C:\Users\11032\AppData\Local\ms-playwright\webkit-2311\Playwright.exe',
}


def check(playwright, engine, width):
    home = Path(tempfile.mkdtemp(prefix='balance-upgrade-', dir=SCRATCH))
    env = {key: value for key, value in os.environ.items() if not key.startswith(('ANTHROPIC_', 'CLAUDE_', 'MAGPIE_', 'CODEX_', 'OPENAI_', 'XDG_', 'UA_PRO_')) and key not in ('NODE_OPTIONS', 'BUN_OPTIONS')}
    env.update(HOME=str(home), USERPROFILE=str(home), APPDATA=str(home / 'appdata'), LOCALAPPDATA=str(home / 'local'), TMP=str(home), TEMP=str(home), TMPDIR=str(home), XDG_CONFIG_HOME=str(home / 'config'), XDG_CACHE_HOME=str(home / 'cache'), UA_PRO_FILE=str(home / 'ua-pro.json'), MAGPIE_CLAUDE_PROFILE_FILE=str(home / 'profile.json'), UA_BALANCE_UPGRADE_FIXTURE='1')
    child = subprocess.Popen([os.environ.get('UA_UI_RUNTIME', 'node'), str(ROOT / 'scripts/ua-checkin-ui-fixture.mjs'), str(home)], cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding='utf-8')
    browser = None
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
        state = lambda: context.request.get(urljoin(info['url'], 'api/pro/state')).json()
        accounts = lambda: context.request.get(urljoin(info['url'], 'api/accounts')).json()['accounts']
        before = (home / 'ua-pro.json').read_bytes()
        page.goto(urljoin(info['url'], 'accounts'), wait_until='networkidle')
        expect(page.locator('#account-list')).to_contain_text('Existing without login')
        expect(page.locator('#connection-balance-list')).to_contain_text('Previously configured Key')
        assert stats()['keyUsage'] == 0 and stats()['login'] == 0
        page.click('#refresh-all')
        expect(page.locator('#connection-balance-list')).to_contain_text('$9.00')
        expect(page.locator('#account-list')).to_contain_text('系统访问令牌或 Cookie')
        expect(page.locator('#refresh-all')).to_be_enabled()
        assert stats()['keyUsage'] == 1 and stats()['login'] == 0 and stats()['checkin'] == 0
        page.get_by_role('button', name='签到 Existing without login', exact=True).click()
        expect(page.locator('#account-list')).to_contain_text('签到失败')
        expect(page.locator('#refresh-all')).to_be_enabled()
        expect(page.locator('#connection-balance-list')).to_contain_text('$9.00')
        assert stats()['checkin'] == 0, 'missing account credentials must fail before a sign-in POST'
        page.click('#connection-refresh-all')
        expect(page.locator('#connection-refresh-all')).to_be_enabled()
        expect(page.locator('#connection-balance-list')).to_contain_text('$9.00')
        assert stats()['keyUsage'] == 2 and accounts()[0]['checkin']['state'] == 'error'
        assert (home / 'ua-pro.json').read_bytes() == before
        assert state()['connections'][0]['auth']['key'] == ''
        page.get_by_role('button', name='编辑 Existing with login Cookie', exact=True).click()
        expect(page.locator('#account-cookie')).to_have_value('')
        expect(page.locator('#cookie-state')).to_contain_text('已保存')
        page.select_option('#site-type', 'agentrouter')
        page.fill('#agent-username', 'additional-username')
        page.fill('#agent-password', 'additional-password')
        page.click('#account-save')
        expect(page.locator('#account-editor')).not_to_be_visible()
        preserved = next(account for account in accounts() if account['name'] == 'Existing with login Cookie')
        assert preserved['secrets']['cookie'], 'changing only the checkin method must preserve existing balance credentials'
        page.get_by_role('button', name='刷新 Existing with login Cookie', exact=True).click()
        expect(page.locator('#account-list tr').filter(has_text='Existing with login Cookie')).to_contain_text('9.00 USD')
        expect(page.locator('#refresh-all')).to_be_enabled()
        assert stats()['login'] == 0 and stats()['checkin'] == 0
        assert (home / 'ua-pro.json').read_bytes() == before
        overflow = page.evaluate('''() => ({ width: innerWidth, scroll: document.documentElement.scrollWidth, nodes: [...document.querySelectorAll('body *')].filter(node => node.getBoundingClientRect().right > innerWidth + 2).map(node => ({tag: node.tagName, id: node.id, width: Math.round(node.getBoundingClientRect().width)})).slice(0, 12) })''')
        assert overflow['scroll'] <= overflow['width'] + 1, overflow
        page.get_by_role('button', name='编辑 Existing without login', exact=True).click()
        expect(page.locator('#access-token')).to_have_value('')
        expect(page.locator('#token-state')).to_contain_text('尚未保存')
        page.press('#account-name', 'Escape')
        expect(page.locator('#account-editor')).not_to_be_visible()
        address = urlsplit(info['url'])
        for account in accounts():
            context.request.post(urljoin(info['url'], 'api/accounts/remove'), headers={'Origin': f'{address.scheme}://{address.netloc}'}, data={'id': account['id']})
        page.click('#accounts-retry') if page.locator('#accounts-retry').is_visible() else page.reload(wait_until='networkidle')
        expect(page.locator('#account-empty')).to_be_visible()
        expect(page.locator('#refresh-all')).to_be_enabled()
        page.click('#refresh-all')
        expect(page.locator('#connection-balance-list')).to_contain_text('$9.00')
        expect(page.locator('#refresh-all')).to_be_enabled()
        assert not errors, errors
        print(f'PASS {engine} {width}: existing connection -> refresh all -> balance visible; sign-in failure or removing its account never hides or mutates Key balance')
        address = urlsplit(info['url'])
        context.request.post(urljoin(info['url'], 'api/cancel'), headers={'Origin': f'{address.scheme}://{address.netloc}'}, data={})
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
        shutil.rmtree(home)


if __name__ == '__main__':
    SCRATCH.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as playwright:
        for engine in BROWSERS:
            for width in (1440, 390):
                check(playwright, engine, width)
