import json
import os
from pathlib import Path, PureWindowsPath
import subprocess
import unittest


ROOT = Path(__file__).resolve().parents[2]


def services(rollback=False):
    # Render deployment placeholders without reading the checkout's .env.
    command = ['docker', 'compose', '--env-file', '.env.example', '-f', 'docker-compose.yml']
    if rollback:
        command.extend(['-f', 'docker-compose.rollback.yml'])
    config = subprocess.check_output(
        [*command, 'config', '--format', 'json'], cwd=ROOT,
        env={**os.environ, 'ALLOWED_ORIGINS': 'https://other.example.test'},
    )
    return json.loads(config)['services']


class ComposeTest(unittest.TestCase):
    def test_base_compose_listener_and_admission_before_overrides_or_entrypoint(self):
        app = services()['app']
        self.assertEqual(app['environment']['HOST'], '0.0.0.0')
        self.assertEqual(app['environment']['PORT'], '443')
        for settings in (app['environment'], app['build'].get('args', {})):
            self.assertNotEqual(settings.get('SRD_LOCAL_LOAD_TEST'), '1')

    def test_root_builds_use_the_checked_dockerignore(self):
        for rollback in (False, True):
            model = services(rollback)
            self.assertEqual(Path(model['app']['build']['context']).resolve(), ROOT)
            for name, service in model.items():
                build = service.get('build')
                if not build or Path(build['context']).resolve() != ROOT:
                    continue
                with self.subTest(service=name, rollback=rollback):
                    self.assertNotIn('dockerfile_inline', build)
                    file = build.get('dockerfile', 'Dockerfile')
                    self.assertFalse(PureWindowsPath(file).drive or Path(file).is_absolute())
                    dockerfile = ROOT / file
                    self.assertTrue(dockerfile.resolve().is_relative_to(ROOT))
                    self.assertTrue(dockerfile.is_file())
                    # Docker prefers this file over the tested root rules.
                    override = dockerfile.with_name(dockerfile.name + '.dockerignore')
                    self.assertFalse(override.exists(), str(override))

    def test_services_building_the_same_image_keep_the_same_origin_policy(self):
        model = services()
        app = model['app']
        self.assertEqual(app['build']['args']['ALLOWED_ORIGINS'], 'https://other.example.test')
        for service in model.values():
            if service.get('image') == app['image'] and 'build' in service:
                self.assertEqual(service['build'].get('args', {}).get('ALLOWED_ORIGINS'),
                                 app['build']['args']['ALLOWED_ORIGINS'])
