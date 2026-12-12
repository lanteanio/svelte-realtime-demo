import json
from pathlib import Path
import subprocess
import unittest


class ComposeTest(unittest.TestCase):
    def test_base_compose_listener_and_admission_before_overrides_or_entrypoint(self):
        # Resolve the base file alone, with deployment placeholders. Do not
        # print the config or read credentials from the checkout's .env.
        config = subprocess.check_output([
            'docker', 'compose', '--env-file', '.env.example',
            '-f', 'docker-compose.yml', 'config', '--format', 'json',
        ], cwd=Path(__file__).resolve().parents[2])
        app = json.loads(config)['services']['app']
        self.assertEqual(app['environment']['HOST'], '0.0.0.0')
        self.assertEqual(app['environment']['PORT'], '443')
        for settings in (app['environment'], app['build'].get('args', {})):
            self.assertNotEqual(settings.get('SRD_LOCAL_LOAD_TEST'), '1')
