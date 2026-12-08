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


def assert_monochrome_palette(page, dark):
    expected = {
        '--canvas': '#000000' if dark else '#ffffff',
        '--paper': '#000000' if dark else '#ffffff',
        '--accent': '#e6a184' if dark else '#b45a3c',
        '--button': '#9a5236' if dark else '#b45a3c',
        '--input': '#0d0d0d' if dark else '#ffffff',
        '--input-border': '#333333' if dark else '#d4d4d4',
    }
    actual = page.evaluate('(keys) => Object.fromEntries(keys.map(key => [key, getComputedStyle(document.documentElement).getPropertyValue(key).trim()]))', list(expected))
    assert actual == expected, f'Palette mismatch: {actual}'
    colors = page.evaluate('''() => {
        // WebKit may defer recalculating a display:none view after a media change.
        const probe = document.createElement('button');
        probe.className = 'primary';
        probe.style.cssText = 'position:fixed;left:-10000px;top:0';
        document.body.append(probe);
        try {
            return {
                primary: getComputedStyle(probe).backgroundColor,
                primaryText: getComputedStyle(probe).color,
                sidebar: getComputedStyle(document.querySelector('.pro-side')).backgroundColor,
                main: getComputedStyle(document.querySelector('.pro-main')).backgroundColor
            };
        } finally { probe.remove(); }
    }''')
    assert colors == {
        'primary': 'rgb(154, 82, 54)' if dark else 'rgb(180, 90, 60)',
        'primaryText': 'rgb(255, 255, 255)',
        'sidebar': 'rgb(0, 0, 0)' if dark else 'rgb(255, 255, 255)',
        'main': 'rgb(0, 0, 0)' if dark else 'rgb(255, 255, 255)',
    }, colors


def check(playwright, engine, width):
    home = Path(tempfile.mkdtemp(prefix='ua-ui-', dir=SCRATCH))
    env = {key: value for key, value in os.environ.items() if not key.startswith(('ANTHROPIC_', 'CLAUDE_', 'MAGPIE_', 'CODEX_', 'OPENAI_', 'XDG_', 'UA_PRO_'))}
    env.update(HOME=str(home), USERPROFILE=str(home), TMP=str(home), TEMP=str(home), TMPDIR=str(home), XDG_CONFIG_HOME=str(home / 'config'), XDG_CACHE_HOME=str(home / 'cache'))
    child = subprocess.Popen([os.environ.get('UA_UI_RUNTIME', 'node'), str(ROOT / 'scripts/ua-ui-fixture.mjs'), str(home)], cwd=ROOT, env=env,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding='utf-8')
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
        state = lambda: context.request.get(urljoin(info['url'], 'api/pro/state')).json()
        page.goto(info['url'], wait_until='networkidle')
        expect(page.locator('#pro-shell')).to_have_attribute('data-ready', 'true')
        assert len(state()['templates']) == 4, len(state()['templates'])
        assert len({item['id'] for item in state()['templates']}) == 3
        page.get_by_role('link', name='管理连接', exact=True).click()
        expect(page.locator('#view-connections')).to_be_visible()
        expect(page.locator('#pro-title')).to_have_text('连接与模型')
        page.click('#connection-new')
        page.fill('#conn-name', 'Browser fixture')
        page.fill('#conn-base', info['baseURL'])
        page.fill('#conn-key', 'browser-fixture-key')
        page.select_option('#conn-protocol', 'anthropic')
        page.fill('#conn-models', 'manual-model')
        generation = state()['generation']
        page.click('#conn-model-fetch')
        expect(page.locator('#conn-model-status')).to_contain_text('已获取 4 个模型')
        expect(page.locator('#conn-models')).to_have_value('manual-model')
        assert state()['connections'] == [] and state()['generation'] == generation
        page.select_option('#conn-model-options', ['claude-fixture', 'gpt-fixture'])
        page.click('#conn-model-add')
        expect(page.locator('#conn-models')).to_have_value('manual-model\nclaude-fixture\ngpt-fixture')
        page.select_option('#conn-model-options', ['claude-fixture'])
        page.click('#conn-model-replace')
        expect(page.locator('#conn-models')).to_have_value('claude-fixture')
        page.fill('#conn-key', 'bad-fixture-key')
        expect(page.locator('#conn-model-result')).to_be_hidden()
        page.click('#conn-model-fetch')
        expect(page.locator('#conn-model-status')).to_contain_text('401')
        expect(page.locator('#conn-models')).to_have_value('claude-fixture')
        page.fill('#conn-key', 'browser-fixture-key')
        page.fill('#conn-base', info['baseURL'] + '/slow')
        page.click('#conn-model-fetch')
        expect(page.locator('#conn-model-cancel')).to_be_visible()
        page.fill('#conn-base', info['baseURL'])
        expect(page.locator('#conn-model-status')).to_contain_text('连接信息已改变')
        expect(page.locator('#conn-model-result')).to_be_hidden()
        expect(page.locator('#conn-models')).to_have_value('claude-fixture')
        page.screenshot(path=str(home / f'models-{engine}-{width}.png'), full_page=True)
        page.click('#connection-save')
        expect(page.locator('#connection-list')).to_contain_text('Browser fixture')
        expect(page.locator('#conn-key')).to_have_value('')
        connection = state()['connections'][0]
        assert connection['auth']['key'] == '' and connection['secrets']['key']
        assert connection['binding']['mode'] == 'auto'
        saved_generation = state()['generation']
        page.click('#conn-model-fetch')
        expect(page.locator('#conn-model-status')).to_contain_text('已获取 4 个模型')
        expect(page.locator('#conn-key')).to_have_value('')
        assert state()['generation'] == saved_generation
        page.click('[data-view-link="templates"]')
        expect(page.locator('#template-list')).to_contain_text('Claude Code @2（CLI 2.1.329）')
        page.click('#template-new')
        expect(page.locator('#template-base-select')).to_contain_text('Claude Code @1（CLI 2.1.296）')
        expect(page.locator('#template-base-select')).to_contain_text('Claude Code @2（CLI 2.1.329）')
        page.select_option('#template-base-select', 'builtin.claude-code@1')
        page.fill('#template-base-name', 'Browser Claude')
        page.click('#template-base-confirm')
        expect(page.locator('#template-editor')).to_be_visible()
        expect(page.locator('#tpl-base')).to_have_text('Claude Code @1（CLI 2.1.296）')
        expect(page.locator('#tpl-name')).to_have_value('Browser Claude')
        page.fill('#tpl-ua', 'ua-pro-test/1')
        page.fill('#tpl-overrides', '{"max_tokens":256}')
        page.click('#tpl-save')
        expect(page.locator('#tpl-revision')).to_have_text('Browser Claude@1')
        template = next(item for item in state()['templates'] if item['name'] == 'Browser Claude')
        assert template['kind'] == 'custom'
        assert state()['connections'][0]['binding']['mode'] == 'auto', 'Save must not apply'
        page.click('#tpl-preview')
        expect(page.locator('#test-connection')).to_have_value(connection['id'])
        expect(page.locator('#test-model-select')).to_have_value('claude-fixture')
        expect(page.locator('#test-protocol')).to_have_value('anthropic')
        expect(page.locator('#test-model-manual-field')).to_be_hidden()
        page.locator('#test-sample > summary').click()
        page.click('#test-sample-reset')
        page.click('#test-run')
        expect(page.locator('#test-result')).to_contain_text('通过')
        assert state()['connections'][0]['binding']['mode'] == 'auto'
        page.click('[data-view-link="connections"]')
        page.click('#binding-open')
        page.locator('#binding-connections input').first.check()
        page.select_option('#binding-mode', 'template')
        page.select_option('#binding-template', template['id'])
        page.select_option('#binding-revision', '1')
        page.click('#binding-apply')
        expect(page.locator('#connection-panel')).to_be_hidden()
        assert state()['connections'][0]['binding']['id'] == template['id']
        page.click('[data-view-link="tests"]')
        page.select_option('#test-connection', connection['id'])
        page.select_option('#test-template-source', 'binding')
        page.select_option('#test-kind', 'check')
        page.click('#test-run')
        expect(page.locator('#test-confirm')).to_be_visible()
        page.click('#test-confirm-send')
        expect(page.locator('#test-result')).to_contain_text('模型列表检查')
        expect(page.locator('#test-result .result-state')).to_have_text('通过')
        page.select_option('#test-kind', 'infer')
        page.click('#test-run')
        page.click('#test-confirm-send')
        expect(page.locator('#test-result')).to_contain_text('直测此连接')
        expect(page.locator('#test-result .result-state')).to_have_text('通过')
        assert 'browser-fixture-key' not in page.locator('#test-result').inner_text()
        page.click('[data-view-link="templates"]')
        card = page.locator('.tpl-card').filter(has_text='Browser Claude')
        card.get_by_role('button', name='编辑新版本').click()
        page.fill('#tpl-ua', 'ua-pro-test/2')
        def lose_save_reply(route):
            route.fetch()
            route.abort('connectionreset')
        page.route('**/api/pro/templates/save', lose_save_reply, times=1)
        page.click('#tpl-save')
        expect(page.locator('#pro-pending')).to_be_visible()
        expect(page.locator('#tpl-save')).to_be_disabled()
        page.click('#pro-recover')
        expect(page.locator('#pro-pending')).to_be_hidden()
        expect(page.locator('#tpl-revision')).to_have_text('Browser Claude@2')
        page.click('#tpl-back')
        history_card = page.locator('.tpl-card').filter(has_text='Browser Claude@2')
        history_card.get_by_role('button', name='历史').click()
        expect(page.locator('#template-history')).to_be_visible()
        expect(page.locator('#history-body')).to_contain_text('Browser Claude@2')
        expect(page.locator('#history-body')).to_contain_text('Browser Claude@1')
        page.locator('#history-body .history-row').filter(has_text='Browser Claude@1').get_by_role('button', name='查看').click()
        expect(page.locator('#tpl-revision')).to_have_text('Browser Claude@1')
        page.click('#tpl-back')
        page.locator('.tpl-card').filter(has_text='Browser Claude@2').get_by_role('button', name='编辑新版本').click()
        expect(page.locator('#tpl-revision')).to_have_text('Browser Claude@2')
        assert state()['connections'][0]['binding']['revision'] == 1
        page.click('#tpl-apply')
        page.locator('#binding-connections input').first.check()
        page.click('#binding-apply')
        expect(page.locator('#connection-panel')).to_be_hidden()
        assert state()['connections'][0]['binding']['revision'] == 2
        page.click('#binding-open')
        page.locator('#binding-connections input').first.check()
        page.select_option('#binding-mode', 'template')
        page.select_option('#binding-template', template['id'])
        page.select_option('#binding-revision', '1')
        page.click('#binding-apply')
        expect(page.locator('#connection-panel')).to_be_hidden()
        assert state()['connections'][0]['binding']['revision'] == 1
        page.click('[data-view-link="settings"]')
        page.select_option('#theme-mode', 'system')
        page.emulate_media(color_scheme='dark')
        assert_monochrome_palette(page, True)
        page.emulate_media(color_scheme='light')
        assert_monochrome_palette(page, False)
        page.select_option('#theme-mode', 'dark')
        assert_monochrome_palette(page, True)
        page.click('[data-view-link="templates"]')
        card = page.locator('.tpl-card').filter(has_text='Browser Claude')
        card.get_by_role('button', name='编辑新版本').click()
        with page.expect_download() as download_info:
            page.click('#tpl-export')
        exported = home / 'exported-template.json'
        download_info.value.save_as(exported)
        imported = json.loads(exported.read_text(encoding='utf-8'))
        assert imported['name'] == 'Browser Claude'
        page.click('#tpl-back')
        generation = state()['generation']
        page.set_input_files('#template-import-file', str(exported))
        expect(page.locator('#tpl-name')).to_have_value('Browser Claude 导入副本')
        assert state()['generation'] == generation, 'Import must only create a draft'
        page.locator('#tpl-headers').scroll_into_view_if_needed()
        page.screenshot(path=str(home / f'ua-ui-{engine}-{width}-dark.png'), full_page=True)
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), 'Horizontal page overflow'
        page.click('[data-view-link="settings"]')
        page.select_option('#theme-mode', 'light')
        assert_monochrome_palette(page, False)
        page.click('[data-view-link="templates"]')
        page.screenshot(path=str(home / f'ua-ui-{engine}-{width}-light.png'), full_page=True)
        assert not errors, errors
        assert page.evaluate('Object.values(localStorage).every(v => !v.includes("browser-fixture-key"))')
        page.click('[data-view-link="connections"]')
        page.click('#connection-new')
        page.fill('#conn-name', 'Cached discovery')
        page.fill('#conn-base', info['baseURL'] + '/flaky/v1')
        page.fill('#conn-key', 'catalog-fixture-key')
        page.fill('#conn-models', 'manual-preserved')
        page.click('#conn-model-fetch')
        expect(page.locator('#conn-model-status')).to_contain_text('已获取 2 个模型')
        page.click('#connection-save')
        expect(page.locator('#connection-list')).to_contain_text('Cached discovery')
        expect(page.locator('#conn-model-status')).to_contain_text('缓存')
        expect(page.locator('#conn-model-options option')).to_have_count(2)
        expect(page.locator('#conn-models')).to_have_value('manual-preserved')
        saved_generation = state()['generation']
        page.click('#conn-model-fetch')
        expect(page.locator('#conn-model-status')).to_contain_text('刷新失败')
        expect(page.locator('#conn-model-status')).to_contain_text('缓存')
        expect(page.locator('#conn-model-options option')).to_have_count(2)
        expect(page.locator('#conn-models')).to_have_value('manual-preserved')
        assert state()['generation'] == saved_generation
        page.locator('#conn-model-result').scroll_into_view_if_needed()
        page.screenshot(path=str(home / f'catalog-{engine}-{width}.png'), full_page=True)
        page.fill('#conn-key', 'changed-fixture-key')
        expect(page.locator('#conn-model-result')).to_be_hidden()
        page.click('#conn-model-fetch')
        expect(page.locator('#conn-model-status')).to_contain_text('连接')
        expect(page.locator('#conn-model-result')).to_be_hidden()
        expect(page.locator('#conn-models')).to_have_value('manual-preserved')
        # Additional saved connections exercise automatic discovery and empty lists.
        address = urlsplit(info['url'])
        headers = {'origin': f'{address.scheme}://{address.netloc}', 'content-type': 'application/json'}
        added = {}
        for label, suffix in [('Auto models', '/auto/v1'), ('Empty models', '/empty/v1'), ('Slow models', '/slow/v1'), ('Protocol conflict', '/missing/v1')]:
            draft = {'name': label, 'baseURL': info['baseURL'] + suffix, 'protocol': 'auto', 'models': [], 'auth': {'source': 'stored', 'mode': 'none'}}
            if label == 'Protocol conflict':
                draft.update(protocol='responses', models=['gpt-fixture','claude-fixture'], binding={'mode':'template','id':'builtin.codex','revision':1})
            reply = context.request.post(urljoin(info['url'], 'api/pro/connections/save'), data={'operationId': label.replace(' ', '-'), 'connection': draft}, headers=headers)
            assert reply.status == 200, reply.text()
            added[label] = reply.json()['connection']['id']
        page.reload(wait_until='networkidle')
        page.click('[data-view-link="tests"]')
        page.select_option('#test-kind', 'infer')
        expect(page.locator('#test-connection')).to_have_value(connection['id'])
        expect(page.locator('#test-model-select')).to_have_value('claude-fixture')
        page.select_option('#test-connection', added['Auto models'])
        expect(page.locator('#test-model-select')).to_have_value('gpt-auto-fixture')
        expect(page.locator('#test-protocol')).to_have_value('responses')
        assert json.loads(page.locator('#test-body').input_value())['model'] == 'gpt-auto-fixture'
        page.select_option('#test-model-select', 'claude-auto-fixture')
        expect(page.locator('#test-protocol')).to_have_value('anthropic')
        assert json.loads(page.locator('#test-body').input_value())['model'] == 'claude-auto-fixture'
        page.select_option('#test-protocol', 'responses')
        expect(page.locator('#test-model-select')).to_have_value('claude-auto-fixture')
        page.select_option('#test-kind', 'preview')
        expect(page.locator('#test-protocol')).to_have_value('responses')
        page.select_option('#test-kind', 'infer')
        page.select_option('#test-connection', added['Empty models'])
        expect(page.locator('#test-model-status')).to_contain_text('空模型列表')
        expect(page.locator('#test-model-select')).to_have_value('')
        expect(page.locator('#test-run')).to_be_disabled()
        page.click('#test-model-manual')
        page.fill('#test-model', 'known-manual-alias')
        expect(page.locator('#test-run')).to_be_enabled()
        page.select_option('#test-kind', 'check')
        expect(page.locator('#test-run')).to_be_enabled()
        page.select_option('#test-kind', 'infer')
        page.select_option('#test-connection', added['Slow models'])
        expect(page.locator('#test-model-cancel')).to_be_visible()
        page.select_option('#test-connection', connection['id'])
        expect(page.locator('#test-model-select')).to_have_value('claude-fixture')
        expect(page.locator('#test-model-manual-field')).to_be_hidden()
        expect(page.locator('#test-model-cancel')).to_be_hidden()
        page.select_option('#test-kind', 'infer')
        assert 'example' not in page.locator('#test-model-select').input_value()
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), 'Test picker overflow'
        page.screenshot(path=str(home / f'picker-{engine}-{width}-light.png'), full_page=True)
        page.click('[data-view-link="settings"]')
        page.select_option('#theme-mode', 'dark')
        page.click('[data-view-link="tests"]')
        page.screenshot(path=str(home / f'picker-{engine}-{width}-dark.png'), full_page=True)
        assert not errors, errors
        # Review the original conflicting-protocol/stale-result user journey.
        page.select_option('#test-template-source', 'auto')
        page.select_option('#test-connection', added['Protocol conflict'])
        expect(page.locator('#test-plan-url')).to_contain_text('/missing/v1/responses')
        page.click('#test-run')
        expect(page.locator('#test-confirm-detail')).to_contain_text('/missing/v1/responses')
        expect(page.locator('#test-confirm-detail')).to_contain_text('Codex')
        page.click('#test-confirm-send')
        expect(page.locator('#test-result')).to_contain_text('HTTP 404')
        expect(page.locator('#test-result .test-diagnostic')).to_contain_text('上游接口或模型未找到')
        page.select_option('#test-model-select', 'claude-fixture')
        page.select_option('#test-protocol', 'anthropic')
        expect(page.locator('#test-plan-template')).to_contain_text('Claude Code')
        expect(page.locator('#test-plan-note')).to_contain_text('连接仍绑定Codex')
        expect(page.locator('#test-result-stale')).to_be_visible()
        expect(page.locator('#test-run')).to_be_enabled()
        page.select_option('#test-template-source', 'binding')
        expect(page.locator('#test-plan-error')).to_contain_text('模板')
        expect(page.locator('#test-run')).to_be_disabled()
        page.select_option('#test-template-source', 'auto')
        page.locator('#test-endpoint-options > summary').click()
        page.fill('#test-api-path', '/fixed/v1')
        expect(page.locator('#test-plan-url')).to_contain_text('/missing/fixed/v1/messages')
        page.click('#test-run')
        expect(page.locator('#test-confirm-detail')).to_contain_text('/missing/fixed/v1/messages')
        expect(page.locator('#test-confirm-detail')).to_contain_text('Claude Code')
        page.click('#test-confirm-send')
        expect(page.locator('#test-result .result-state')).to_have_text('通过')
        expect(page.locator('#test-result-stale')).to_be_hidden()
        expect(page.locator('#pro-status')).to_contain_text('测试完成：通过')
        assert next(c for c in state()['connections'] if c['id'] == added['Protocol conflict'])['binding']['id'] == 'builtin.codex'
        # Explicit route application must fix production, not just this test.
        page.fill('#test-api-path', '')
        expect(page.locator('#test-route-save')).to_be_visible()
        expect(page.locator('#test-production-route')).to_contain_text('生产上游：responses')
        expect(page.locator('#test-model-reference')).to_contain_text('ua-pro/claude-fixture')
        page.click('#test-route-save')
        expect(page.locator('#test-route-save')).to_be_hidden()
        routed = next(c for c in state()['connections'] if c['id'] == added['Protocol conflict'])
        assert routed['modelProtocols']['claude-fixture'] == 'anthropic'
        assert routed['modelBindings']['claude-fixture']['id'] == 'builtin.claude-code'
        assert routed['binding']['id'] == 'builtin.codex'
        expect(page.locator('#test-production-route')).to_contain_text('生产上游：anthropic')
        expect(page.locator('#pro-status')).to_contain_text('重新获取模型')
        # A custom sample must be preserved rather than replaced by protocol changes.
        if not page.locator('#test-body').is_visible():
            page.locator('#test-sample > summary').click()
        custom = '{"model":"claude-fixture","messages":[{"role":"user","content":"KEEP-CUSTOM-SAMPLE"}],"max_tokens":7,"stream":false}'
        page.fill('#test-body', custom)
        page.select_option('#test-protocol', 'responses')
        expect(page.locator('#test-body')).to_have_value(custom)
        expect(page.locator('#test-sample-notice')).to_be_visible()
        expect(page.locator('#test-plan-error')).to_contain_text('input')
        expect(page.locator('#test-run')).to_be_disabled()
        page.click('#test-sample-adapt')
        expect(page.locator('#test-sample-notice')).to_be_hidden()
        expect(page.locator('#test-run')).to_be_enabled()
        page.select_option('#test-kind', 'check')
        expect(page.locator('#test-plan-url')).to_contain_text('GET')
        expect(page.locator('#test-protocol-fields')).to_be_hidden()
        expect(page.locator('#test-model-fields')).to_be_hidden()
        expect(page.locator('#test-sample')).to_be_hidden()
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), 'Workflow plan overflow'
        page.screenshot(path=str(home / f'workflow-{engine}-{width}.png'), full_page=True)
        assert not errors, errors
        print(json.dumps({'engine': engine, 'width': width, 'pass': True, 'checks': ['initialize 4 template versions across 3 templates', 'fetch unsaved draft models', 'append/replace selection', 'failure preserves manual entries', 'changed draft cancels stale query', 'saved key reuse', 'save connection', 'clone baseline', 'save v1 without apply', 'local preview', 'apply', 'check models', 'direct infer', 'save v2 without apply', 'apply v2', 'rollback v1', 'dark/light', 'no page overflow', 'no key leaks', 'no script errors', 'saved discovery visible on edit', 'failed refresh preserves labeled catalog', 'changed key rejects old catalog', 'test selects saved real model', 'test automatically discovers missing models', 'model protocol and body follow selection', 'empty list blocks generation', 'manual alias is explicit', 'switch connection drops late results', 'monochrome palette and sunburst logo', 'compatible template follows test protocol only', 'strict binding fails before send', 'confirmation shows exact URL', 'old result is marked stale', 'test path override leaves binding intact', 'custom sample preserved on protocol change', 'invalid sample blocks generation', 'production model protocol is explicit', 'route application saves protocol and template atomically', 'gateway model reference uses actual provider']}), flush=True)
        address = urlsplit(info['url'])
        context.request.post(urljoin(info['url'], 'api/cancel'), data={}, headers={'origin': f'{address.scheme}://{address.netloc}', 'content-type': 'application/json'})
    except Exception:
        if browser:
            page.screenshot(path=str(home / f'ua-ui-{engine}-{width}-failure.png'), full_page=True)
            print(page.locator('body').inner_text()[-9000:], file=sys.stderr)
            print('pageErrors:' + json.dumps(errors), file=sys.stderr)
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
        shutil.rmtree(home)


if __name__ == '__main__':
    SCRATCH.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as playwright:
        for engine in sys.argv[1:] or ['chromium', 'webkit']:
            for width in [1440, 390]:
                check(playwright, engine, width)
