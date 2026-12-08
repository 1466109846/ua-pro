"""Safety contracts for the real Go panel acceptance harness (offline).
Run: python -I scripts/ua-provider-panel-test.py
"""
import importlib.util
import os
import sys
from pathlib import Path
import unittest

sys.dont_write_bytecode = True

CHECK = Path(__file__).with_name('ua-provider-panel-check.py')


class PanelHarnessContracts(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location('ua_provider_panel_check', CHECK)
        cls.harness = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.harness)

    def test_rejects_real_home_or_workspace_as_scratch(self):
        for path in (Path.home(), CHECK.parent.parent, self.harness.SCRATCH):
            with self.subTest(path=path), self.assertRaises(ValueError):
                self.harness.checked_task(path)

    def test_accepts_only_own_task_directory(self):
        path = self.harness.SCRATCH / 'ua-provider-panel-contract-fixture'
        self.assertEqual(self.harness.checked_task(path), path.resolve())
        with self.assertRaises(ValueError):
            self.harness.checked_task(self.harness.SCRATCH / 'other-session')

    def test_environment_clears_credentials_and_redirects_every_home(self):
        task = self.harness.SCRATCH / 'ua-provider-panel-contract-fixture'
        inherited = {'PATH': os.environ['PATH'], 'SystemRoot': os.environ.get('SystemRoot', ''),
                     'ANTHROPIC_API_KEY': 'real-key-must-be-dropped', 'CLAUDE_CONFIG_DIR': 'real-path',
                     'OPENAI_API_KEY': 'real-openai', 'CODEX_HOME': 'real-codex',
                     'UA_PRO_FILE': 'real-ua-file', 'MAGPIE_ADDR': '0.0.0.0:3429',
                     'NODE_OPTIONS': '--require=unsafe.js', 'HTTP_PROXY': 'http://remote:8080',
                     'GITHUB_TOKEN': 'real-token', 'NPM_TOKEN': 'real-npm'}
        env = self.harness.clean_env(task, inherited)
        for name in ('ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GITHUB_TOKEN', 'NPM_TOKEN', 'NODE_OPTIONS'):
            self.assertNotIn(name, env)
        for name in ('HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TMP', 'TEMP', 'TMPDIR',
                     'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR'):
            self.assertTrue(Path(env[name]).resolve().is_relative_to(task.resolve()), name)
        self.assertEqual(env['MAGPIE_NO_ACCOUNTS'], '1')
        self.assertEqual(env['MAGPIE_NO_STATS'], '1')

    def test_browser_network_allows_only_owned_loopback_ports(self):
        allowed = {12345, 23456}
        for url in ('http://127.0.0.1:12345/', 'http://[::1]:23456/api/providers'):
            self.assertTrue(self.harness.allowed_url(url, allowed), url)
        for url in ('https://example.com/', 'http://127.0.0.1:3429/',
                    'http://localhost:12345/', 'http://user:pass@127.0.0.1:12345/',
                    'file:///C:/Users/real/config.json'):
            self.assertFalse(self.harness.allowed_url(url, allowed), url)

    def test_seed_keeps_independent_provider_model_account_identity(self):
        state, auth = self.harness.seed_data('http://127.0.0.1:12345')
        self.assertEqual({item['siteId'] for item in state['connections']}, {'Gemini', 'fgg'})
        self.assertTrue(all(item['independent'] for item in state['connections']))
        for item in state['connections']:
            provider = 'ua-pro-' + item['siteId']
            slot = self.harness.marker_slot(provider, item['id'])
            self.assertEqual(auth[slot]['metadata']['uaConnectionId'], item['id'])
            self.assertEqual(auth[slot]['key'], 'ua-pro:connection:' + item['id'])
            self.assertTrue(item['models'])
        self.assertEqual(state['templates'][0]['id'], 'custom.panel-web')
        self.assertEqual(state['templates'][0]['revision'], 1)


if __name__ == '__main__':
    unittest.main(verbosity=2)
