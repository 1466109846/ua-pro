"""浏览器实测：Gemini 连接在 auto 模式下套用 Antigravity CLI 模板发送，上游收到 antigravity UA。"""
import json, os, subprocess, tempfile, urllib.request
from pathlib import Path
from urllib.parse import urljoin
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
SCRATCH = ROOT / 'runtime' / 'scratch'; SCRATCH.mkdir(parents=True, exist_ok=True)
CHROME = os.environ.get('UA_UI_CHROME', r'C:\Program Files\Google\Chrome\Application\chrome.exe')

home = Path(tempfile.mkdtemp(prefix='ua-antigravity-', dir=SCRATCH))
env = {k: v for k, v in os.environ.items() if not k.startswith(('ANTHROPIC_', 'CLAUDE_', 'MAGPIE_', 'CODEX_', 'OPENAI_', 'XDG_', 'UA_PRO_', 'GEMINI_', 'GOOGLE_'))}
env.update(HOME=str(home), USERPROFILE=str(home), TMP=str(home), TEMP=str(home))
child = subprocess.Popen(['node', str(ROOT / 'scripts/ua-ui-fixture.mjs'), str(home)], cwd=ROOT, env=env,
                         stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding='utf-8')
try:
    info = json.loads(child.stdout.readline())
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=CHROME, headless=True)
        page = browser.new_context(viewport={'width': 1280, 'height': 950}).new_page(); page.set_default_timeout(10000)
        errors = []; page.on('pageerror', lambda e: errors.append(str(e))); page.on('dialog', lambda d: d.accept())
        page.goto(info['url'], wait_until='networkidle')
        expect(page.locator('#pro-shell')).to_have_attribute('data-ready', 'true')
        page.click('[data-view-link="connections"]'); page.click('#connection-new')
        page.fill('#conn-name', 'Gemini fixture'); page.fill('#conn-base', info['baseURL']); page.fill('#conn-key', 'browser-fixture-key')
        page.select_option('#conn-protocol', 'gemini'); page.fill('#conn-models', 'gemini-fixture')
        page.click('#connection-save'); expect(page.locator('#connection-list')).to_contain_text('Gemini fixture')
        page.click('[data-view-link="tests"]')
        page.select_option('#test-kind', 'infer')
        page.select_option('#test-protocol', 'gemini')
        if page.locator('#test-model-manual-field').is_hidden(): page.click('#test-model-manual')
        page.fill('#test-model', 'gemini-fixture'); page.wait_for_timeout(300)
        print('plan-state:', page.inner_text('#test-plan-state'))
        print('plan-note :', page.inner_text('#test-plan-note'))
        expect(page.locator('#test-run')).to_be_enabled()
        page.click('#test-run')
        if page.locator('#test-confirm-send').is_visible(): page.click('#test-confirm-send')
        expect(page.locator('#test-result')).not_to_contain_text('正在测试', timeout=15000)
        print('result    :', page.inner_text('#test-result')[:300].replace('\n', ' | '))
        page.screenshot(path=str(home / 'after-send.png'), full_page=True)
        calls = json.load(urllib.request.urlopen(urljoin(info['baseURL'], '/__fixture/calls')))
        gem = [c for c in calls if ':generateContent' in c['path'] or ':streamGenerateContent' in c['path']]
        assert gem, f'上游未收到 Gemini 请求: {[c["path"] for c in calls]}'
        ua = gem[-1]['headers'].get('user-agent', '')
        print('upstream  :', gem[-1]['path'], '| UA =', ua)
        assert ua.startswith('antigravity/cli/1.1.22'), ua
        assert not errors, errors
        print('OK  screens:', home)
        browser.close()
finally:
    child.terminate()
