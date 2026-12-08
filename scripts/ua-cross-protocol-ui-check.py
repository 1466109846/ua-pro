"""浏览器实测：Codex 模板跨协议用于 Chat Completions / Gemini 模型时，测试页可以发送。"""
import json, os, subprocess, tempfile
from pathlib import Path
from urllib.parse import urljoin
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
SCRATCH = ROOT / 'runtime' / 'scratch'
CHROME = os.environ.get('UA_UI_CHROME', r'C:\Program Files\Google\Chrome\Application\chrome.exe')

home = Path(tempfile.mkdtemp(prefix='ua-cross-', dir=SCRATCH))
env = {k: v for k, v in os.environ.items() if not k.startswith(('ANTHROPIC_', 'CLAUDE_', 'MAGPIE_', 'CODEX_', 'OPENAI_', 'XDG_', 'UA_PRO_'))}
env.update(HOME=str(home), USERPROFILE=str(home), TMP=str(home), TEMP=str(home))
child = subprocess.Popen(['node', str(ROOT / 'scripts/ua-ui-fixture.mjs'), str(home)], cwd=ROOT, env=env,
                         stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding='utf-8')
try:
    info = json.loads(child.stdout.readline())
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=CHROME, headless=True)
        context = browser.new_context(viewport={'width': 1280, 'height': 950})
        page = context.new_page(); page.set_default_timeout(10000)
        errors = []; page.on('pageerror', lambda e: errors.append(str(e))); page.on('dialog', lambda d: d.accept())
        page.goto(info['url'], wait_until='networkidle')
        expect(page.locator('#pro-shell')).to_have_attribute('data-ready', 'true')
        page.click('[data-view-link="connections"]')
        page.click('#connection-new')
        page.fill('#conn-name', 'Cross fixture'); page.fill('#conn-base', info['baseURL']); page.fill('#conn-key', 'browser-fixture-key')
        page.select_option('#conn-protocol', 'chat-completions'); page.fill('#conn-models', 'gemini-fixture')
        page.click('#connection-save'); expect(page.locator('#connection-list')).to_contain_text('Cross fixture')

        page.click('[data-view-link="tests"]')
        page.select_option('#test-kind', 'infer')
        page.select_option('#test-template-source', 'ref')
        page.select_option('#test-template', label='Codex')
        page.select_option('#test-protocol', 'chat-completions')
        page.select_option('#test-operation', 'chat/completions')
        if page.locator('#test-model-manual-field').is_hidden(): page.click('#test-model-manual')
        page.fill('#test-model', 'gemini-fixture')
        page.wait_for_timeout(300)
        print('plan-state:', page.inner_text('#test-plan-state'))
        print('plan-error:', page.inner_text('#test-plan-error') or '(无)')
        print('plan-note :', page.inner_text('#test-plan-note'))
        expect(page.locator('#test-run')).to_be_enabled()
        page.screenshot(path=str(home / 'before-send.png'), full_page=True)
        page.click('#test-run')
        if page.locator('#test-confirm-send').is_visible(): page.click('#test-confirm-send')
        expect(page.locator('#test-result')).not_to_contain_text('正在测试', timeout=15000)
        print('result    :', page.inner_text('#test-result')[:400].replace('\n', ' | '))
        page.screenshot(path=str(home / 'after-send.png'), full_page=True)
        calls = context.request.get(urljoin(info['url'], '/__fixture/calls')) if False else None
        print('pageerrors:', errors or '(无)')
        print('screens   :', home)
        browser.close()
finally:
    child.terminate()
