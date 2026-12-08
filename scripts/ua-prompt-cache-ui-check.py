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
MODEL = 'gpt-6-astra-cc-format'
BROWSERS = {
    'chromium': r'C:\Users\11032\AppData\Local\ms-playwright\chromium-1248\chrome-win64\chrome.exe',
    'webkit': r'C:\Users\11032\AppData\Local\ms-playwright\webkit-2311\Playwright.exe',
}


def check(playwright, engine, width):
    home = Path(tempfile.mkdtemp(prefix='messages-cache-ui-', dir=SCRATCH))
    env = {key: value for key, value in os.environ.items() if not key.startswith(('ANTHROPIC_', 'CLAUDE_', 'MAGPIE_', 'CODEX_', 'OPENAI_', 'XDG_', 'UA_PRO_')) and key not in ('NODE_OPTIONS', 'BUN_OPTIONS')}
    env.update(HOME=str(home), USERPROFILE=str(home), APPDATA=str(home), LOCALAPPDATA=str(home), TMP=str(home), TEMP=str(home), TMPDIR=str(home), XDG_CONFIG_HOME=str(home / 'config'), XDG_CACHE_HOME=str(home / 'cache'))
    child = subprocess.Popen([os.environ.get('UA_UI_RUNTIME', 'node'), str(ROOT / 'scripts/ua-ui-fixture.mjs'), str(home)], cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding='utf-8')
    browser = None
    try:
        info = json.loads(child.stdout.readline())
        browser = getattr(playwright, engine).launch(executable_path=BROWSERS[engine], headless=True)
        context = browser.new_context(viewport={'width': width, 'height': 950}, reduced_motion='reduce')
        page = context.new_page()
        page.set_default_timeout(15000)
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.on('dialog', lambda dialog: dialog.accept())
        state = lambda: context.request.get(urljoin(info['url'], 'api/pro/state')).json()
        page.goto(info['url'], wait_until='networkidle')
        expect(page.locator('#pro-shell')).to_have_attribute('data-ready', 'true')
        page.get_by_role('link', name='管理连接', exact=True).click()
        page.click('#connection-new')
        page.fill('#conn-name', 'Messages relay fixture')
        page.fill('#conn-base', info['baseURL'])
        page.fill('#conn-key', 'sk-browser-cache-fixture')
        page.fill('#conn-models', MODEL + '\nclaude-other-fixture')
        page.click('#connection-save')
        expect(page.locator('#connection-list')).to_contain_text('Messages relay fixture')
        connection = state()['connections'][0]
        page.click('[data-view-link="tests"]')
        page.select_option('#test-connection', connection['id'])
        page.select_option('#test-model-select', MODEL)
        page.select_option('#test-kind', 'infer')
        expect(page.locator('#test-protocol')).to_have_value('anthropic')
        expect(page.locator('#test-plan-url')).to_contain_text('/v1/messages')
        page.click('#test-run')
        page.click('#test-confirm-send')
        expect(page.locator('#test-result')).to_contain_text('HTTP 400')
        expect(page.locator('#test-result')).to_contain_text('prompt_cache_key is required')
        page.click('[data-view-link="templates"]')
        page.click('#template-new')
        page.select_option('#template-base-select', 'builtin.claude-code@1')
        page.fill('#template-base-name', 'CC relay session cache')
        page.click('#template-base-confirm')
        page.locator('#tpl-prompt-cache-details > summary').click()
        expect(page.locator('#tpl-prompt-cache-key')).to_have_value('off')
        page.select_option('#tpl-prompt-cache-key', 'session')
        page.click('#tpl-save')
        expect(page.locator('#tpl-revision')).to_have_text('CC relay session cache@1')
        saved = next(item for item in state()['templates'] if item['name'] == 'CC relay session cache')
        assert saved['body']['promptCacheKey'] == 'session'
        page.click('#tpl-apply')
        page.locator('#binding-connections input').first.check()
        page.select_option('#binding-scope', 'model')
        page.fill('#binding-model', MODEL)
        page.click('#binding-apply')
        expect(page.locator('#connection-panel')).to_be_hidden()
        updated = state()['connections'][0]
        assert updated['modelBindings'][MODEL]['id'] == saved['id']
        assert updated['binding']['mode'] == 'auto'
        assert 'claude-other-fixture' not in updated['modelBindings']
        page.click('[data-view-link="tests"]')
        page.select_option('#test-connection', connection['id'])
        page.select_option('#test-model-select', MODEL)
        page.select_option('#test-kind', 'infer')
        page.click('#test-run')
        page.click('#test-confirm-send')
        expect(page.locator('#test-result .result-state')).to_have_text('通过')
        expect(page.locator('#test-result')).to_contain_text('prompt_cache_key')
        page.select_option('#test-model-select', 'claude-other-fixture')
        page.select_option('#test-kind', 'preview')
        page.click('#test-run')
        expect(page.locator('#test-result .result-state')).to_have_text('通过')
        assert 'prompt_cache_key' not in page.locator('#test-result').inner_text(), 'unselected model inherited relay cache rule'
        assert not errors, errors
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
        print(f'PASS {engine} {width}: Messages 400 -> opt-in session cache template -> single-model binding -> 200; other model unchanged')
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
