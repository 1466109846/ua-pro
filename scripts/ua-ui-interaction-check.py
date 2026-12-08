"""Browser check: operation feedback, opened panels and test results stay where the user is looking."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from urllib.parse import urljoin, urlsplit
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
SCRATCH = ROOT / 'runtime' / 'scratch'
BROWSERS = {
    'chromium': r'C:\Users\11032\AppData\Local\ms-playwright\chromium-1248\chrome-win64\chrome.exe',
    'webkit': r'C:\Users\11032\AppData\Local\ms-playwright\webkit-2311\Playwright.exe',
}
IN_VIEW = '(selector) => { const box = document.querySelector(selector).getBoundingClientRect(); return box.top > -2 && box.top < innerHeight - 40 && box.height > 0 }'


def isolated_env(home):
    env = {key: value for key, value in os.environ.items() if not key.startswith(('ANTHROPIC_', 'CLAUDE_', 'MAGPIE_', 'CODEX_', 'OPENAI_', 'XDG_', 'UA_PRO_'))}
    env.update(HOME=str(home), USERPROFILE=str(home), TMP=str(home), TEMP=str(home), TMPDIR=str(home), XDG_CONFIG_HOME=str(home / 'config'), XDG_CACHE_HOME=str(home / 'cache'))
    return env


def open_view(page, view):
    page.click(f'.pro-nav [data-view-link="{view}"]')
    expect(page.locator(f'#view-{view}')).to_be_visible()


def check(playwright, engine, width):
    home = Path(tempfile.mkdtemp(prefix='ua-interaction-', dir=SCRATCH))
    child = subprocess.Popen([os.environ.get('UA_UI_RUNTIME', 'node'), str(ROOT / 'scripts/ua-ui-fixture.mjs'), str(home)], cwd=ROOT, env=isolated_env(home),
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding='utf-8')
    browser = None
    page = None
    errors = []
    try:
        info = json.loads(child.stdout.readline())
        address = urlsplit(info['url'])
        headers = {'origin': f'{address.scheme}://{address.netloc}', 'content-type': 'application/json'}
        browser = getattr(playwright, engine).launch(executable_path=BROWSERS[engine], headless=True)
        context = browser.new_context(viewport={'width': width, 'height': 844 if width < 700 else 900}, reduced_motion='reduce')
        page = context.new_page()
        page.set_default_timeout(10000)
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto(info['url'], wait_until='networkidle')
        expect(page.locator('#pro-shell')).to_have_attribute('data-ready', 'true')
        # Empty states guide the user instead of leaving bare panels.
        expect(page.locator('#overview-connections')).to_contain_text('暂无连接')
        open_view(page, 'connections')
        expect(page.locator('#connection-list .empty')).to_contain_text('还没有连接')
        page.close()
        for index in range(4):
            draft = {'name': f'Fixture {index}', 'baseURL': info['baseURL'] + '/v1', 'protocol': 'anthropic', 'models': ['claude-fixture'], 'auth': {'source': 'stored', 'mode': 'none'}}
            reply = context.request.post(urljoin(info['url'], 'api/pro/connections/save'), data={'operationId': f'interaction-{index}', 'connection': draft}, headers=headers)
            assert reply.status == 200, reply.text()
        page = context.new_page()
        page.set_default_timeout(10000)
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.on('dialog', lambda dialog: dialog.accept())
        page.goto(info['url'], wait_until='networkidle')
        expect(page.locator('#pro-shell')).to_have_attribute('data-ready', 'true')

        # Hash navigation follows the address bar and the back button.
        page.evaluate("location.hash = '#templates'")
        expect(page.locator('#pro-title')).to_have_text('模板库')
        open_view(page, 'settings')
        expect(page.locator('#session-info')).to_contain_text('编辑会话')
        assert 'saveStatus' not in page.locator('#session-info').inner_text()
        page.go_back()
        expect(page.locator('#pro-title')).to_have_text('模板库')

        # Editing the last card reveals the form and focuses its first field.
        open_view(page, 'connections')
        expect(page.locator('.conn-card')).to_have_count(4)
        assert '默认协议 Messages' in page.locator('.conn-card').first.inner_text()
        page.locator('.conn-card').last.get_by_role('button', name='编辑').click()
        expect(page.locator('#conn-name')).to_be_focused()
        assert page.evaluate(IN_VIEW, '#connection-form'), 'opened connection form is off screen'

        # A server-side field error is shown next to the save button and marks the field.
        page.check('#conn-independent')
        page.fill('#conn-site', '')
        page.click('#connection-save')
        expect(page.locator('#connection-form-error')).to_contain_text('站点')
        expect(page.locator('#conn-site')).to_have_attribute('aria-invalid', 'true')
        expect(page.locator('#conn-site')).to_be_focused()
        expect(page.locator('#pro-error')).to_be_hidden()
        page.fill('#conn-site', 'interaction')
        expect(page.locator('#conn-site')).not_to_have_attribute('aria-invalid', 'true')
        page.click('#connection-save')
        expect(page.locator('#connection-form-status')).to_contain_text('连接已保存')
        expect(page.locator('#connection-form-error')).to_be_hidden()

        # Read-only templates do not offer draft actions.
        open_view(page, 'templates')
        page.locator('.tpl-card').first.get_by_role('button', name='查看规则').click()
        expect(page.locator('#tpl-save')).to_be_hidden()
        expect(page.locator('#tpl-discard')).to_be_hidden()
        assert page.evaluate(IN_VIEW, '#template-editor')

        # Running a test brings the verdict into view.
        open_view(page, 'tests')
        page.locator('#test-run').scroll_into_view_if_needed()
        page.click('#test-run')
        expect(page.locator('#test-result .result-state')).to_have_text('通过')
        assert page.evaluate(IN_VIEW, '#test-result .result-state'), 'test verdict is off screen'
        expect(page.locator('#test-result')).not_to_contain_text('使用绑定模板')

        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), 'horizontal page overflow'
        assert not errors, errors
        print(json.dumps({'engine': engine, 'width': width, 'pass': True, 'checks': ['empty states guide the user', 'hash and back navigation', 'readable session info', 'edit reveals and focuses form', 'field error inside form', 'error clears on input', 'save status next to button', 'read-only template actions hidden', 'test verdict visible', 'no page overflow', 'no script errors']}, ensure_ascii=False), flush=True)
        context.request.post(urljoin(info['url'], 'api/cancel'), data={}, headers=headers)
    except Exception:
        if page:
            page.screenshot(path=str(home / f'interaction-{engine}-{width}-failure.png'), full_page=True)
            print(page.locator('body').inner_text()[-4000:], file=sys.stderr)
            print('pageErrors:' + json.dumps(errors), file=sys.stderr)
            print('failure screenshot kept in ' + str(home), file=sys.stderr)
            home = None
        raise
    finally:
        if browser:
            browser.close()
        child.terminate()
        try:
            child.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            child.kill()
            child.communicate()
        if home:
            shutil.rmtree(home)


if __name__ == '__main__':
    SCRATCH.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as playwright:
        for engine in sys.argv[1:] or ['chromium', 'webkit']:
            for width in [1440, 768, 390]:
                check(playwright, engine, width)
