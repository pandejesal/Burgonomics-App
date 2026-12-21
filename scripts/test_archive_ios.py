import base64
import io
import os
import pathlib
import plistlib
import subprocess
import tempfile
import types
import unittest
from unittest import mock

import archive_ios
from archive_ios import SIGNING_KEYS, signing_mode


PROFILE = {
    'UUID': '11111111-2222-3333-4444-555555555555',
    'Entitlements': {
        'application-identifier': 'ABCDE12345.com.burgonomics',
        'aps-environment': 'production',
    },
}

SIGNING_ENV = {
    'ASC_API_KEY_BASE64': base64.b64encode(b'synthetic-api-key').decode('ascii'),
    'ASC_KEY_ID': 'ABCDE12345',
    'ASC_ISSUER_ID': '11111111-2222-3333-4444-555555555555',
    'APPLE_TEAM_ID': 'ABCDE12345',
    'IOS_CERTIFICATE_BASE64': base64.b64encode(b'synthetic-p12').decode('ascii'),
    'IOS_CERTIFICATE_PASSWORD': 'synthetic-certificate-password',
    'IOS_PROFILE_BASE64': base64.b64encode(b'synthetic-profile').decode('ascii'),
}

KEYCHAIN_PASSWORD = 'synthetic-keychain-password'
PROFILE_PATH_PART = 'Library/MobileDevice/Provisioning Profiles'


def flatten(argv):
    if len(argv) == 1 and isinstance(argv[0], (list, tuple)):
        return tuple(argv[0])
    return tuple(argv)


def split_security_line(line):
    """Mirror SecurityTool split_line for the subset the archive script emits."""
    args = []
    current = []
    in_arg = False
    escaped = False
    quote = None
    for char in line.rstrip('\n'):
        if escaped:
            current.append(char)
            escaped = False
            in_arg = True
        elif char == '\\':
            escaped = True
            in_arg = True
        elif quote is not None:
            if char == quote:
                args.append(''.join(current))
                current = []
                in_arg = False
                quote = None
            else:
                current.append(char)
        elif char in ('"', "'"):
            quote = char
            in_arg = True
        elif char in (' ', '\t'):
            if in_arg:
                args.append(''.join(current))
                current = []
                in_arg = False
        else:
            current.append(char)
            in_arg = True
    if escaped:
        raise AssertionError('dangling escape in security interactive line')
    if quote is not None:
        raise AssertionError('unterminated quote in security interactive line')
    if in_arg:
        args.append(''.join(current))
    return args


class SecurityInputTest(unittest.TestCase):
    """Secrets ride stdin for `security -i`; argv stays free of credentials."""

    def test_child_env_strips_signing_and_step_secrets(self):
        parent = {key: 'synthetic' for key in archive_ios.CHILD_ENV_STRIPPED}
        parent['PATH'] = '/usr/bin:/bin'
        self.assertEqual(archive_ios.child_env(parent), {'PATH': '/usr/bin:/bin'})

    def test_interactive_line_round_trips_quotes_and_backslashes(self):
        line = archive_ios.security_interactive_line(
            ('import', 'a "quoted" value', 'back\\slash', 'plain'))
        self.assertTrue(line.endswith('\n'))
        self.assertEqual(
            split_security_line(line),
            ['import', 'a "quoted" value', 'back\\slash', 'plain'],
        )

    def test_interactive_line_refuses_control_characters_and_oversize(self):
        for bad in ('line1\nline2', 'line1\rline2', 'line1\x00line2', 'tab\there'):
            with self.subTest(bad=bad):
                with self.assertRaisesRegex(ValueError, 'control characters'):
                    archive_ios.security_interactive_line(('import', bad))
        with self.assertRaisesRegex(ValueError, 'exceeds input limit'):
            archive_ios.security_interactive_line(('import', 'A' * 4096))


class Base64SecretTest(unittest.TestCase):
    """Wrapped base64 secrets must decode; corrupt ones must not."""

    def test_wrapped_secret_decodes(self):
        payload = b'-----BEGIN PRIVATE KEY-----\n0123456789abcdef\n-----END PRIVATE KEY-----\n'
        encoded = base64.encodebytes(payload).decode('ascii')
        self.assertIn('\n', encoded)
        self.assertEqual(archive_ios.decode_base64_secret('SECRET', {'SECRET': encoded}), payload)

    def test_corrupt_secret_still_fails_closed(self):
        for bad in ('not base64!!!', 'ab', '%%%'):
            with self.subTest(bad=bad):
                with self.assertRaises(Exception):
                    archive_ios.decode_base64_secret('SECRET', {'SECRET': bad})

    def test_empty_secret_names_the_variable(self):
        with self.assertRaisesRegex(ValueError, 'SECRET'):
            archive_ios.decode_base64_secret('SECRET', {'SECRET': ' \n '})


class FakeProcess:
    """Hermetic stand-in for the module's ``subprocess``; runs no native command."""

    DEVNULL = subprocess.DEVNULL
    CalledProcessError = subprocess.CalledProcessError
    CompletedProcess = subprocess.CompletedProcess

    def __init__(self, search_list='"/Users/tester/Library/Keychains/login.keychain-db"',
                 profile=PROFILE):
        self.search_list = search_list
        self.profile = profile
        self.run_calls = []
        self.raw_run_calls = []
        self.check_output_calls = []
        self.labels = []
        self._failures = []
        self._exits = {}
        self._hooks = []
        self._counts = {}

    def fail(self, label, error, occurrence=1):
        self._failures.append((label, occurrence, error))

    def exit_with(self, label, code, occurrence=1):
        self._exits[(label, occurrence)] = code

    def hook(self, label, action, occurrence=1):
        self._hooks.append((label, occurrence, action))

    @staticmethod
    def label(argv):
        argv = flatten(argv)
        if tuple(argv[:3]) == ('security', 'cms', '-D'):
            return 'decode-profile'
        if tuple(argv[:4]) == ('security', 'list-keychains', '-d', 'user'):
            return 'write-search-list' if '-s' in argv[4:] else 'read-search-list'
        if argv[0] == 'security':
            return argv[1]
        if argv[0] == 'xcodebuild':
            return 'export-archive' if '-exportArchive' in argv else 'build-archive'
        return argv[0]

    def _dispatch(self, argv):
        label = self.label(argv)
        self.labels.append(label)
        self._counts[label] = self._counts.get(label, 0) + 1
        occurrence = self._counts[label]
        for wanted, wanted_occurrence, action in self._hooks:
            if (wanted, wanted_occurrence) == (label, occurrence):
                action(argv)
        if label == 'create-keychain':
            # A real `security create-keychain` leaves the file on disk.
            path = pathlib.Path(argv[-1])
            if not path.exists():
                path.write_bytes(b'synthetic-keychain')
        for wanted, wanted_occurrence, error in self._failures:
            if (wanted, wanted_occurrence) == (label, occurrence):
                raise error
        return label, self._exits.get((label, occurrence), 0)

    @staticmethod
    def interactive_logical(argv, kwargs):
        if tuple(argv[:3]) != ('security', '-q', '-i'):
            return tuple(argv)
        line = kwargs.get('input')
        if not isinstance(line, str) or line.count('\n') != 1 or not line.endswith('\n'):
            raise AssertionError('interactive security input must be exactly one line')
        return ('security',) + tuple(split_security_line(line))

    def run(self, *argv, **kwargs):
        raw = flatten(argv)
        self.raw_run_calls.append((raw, kwargs))
        argv = self.interactive_logical(raw, kwargs)
        self.run_calls.append((argv, kwargs))
        _, code = self._dispatch(argv)
        return subprocess.CompletedProcess(argv, code)

    def check_output(self, *argv, **kwargs):
        argv = flatten(argv)
        self.check_output_calls.append((argv, kwargs))
        label, _ = self._dispatch(argv)
        if label == 'read-search-list':
            return self.search_list
        if label == 'decode-profile':
            return plistlib.dumps(self.profile)
        raise AssertionError('unexpected check_output: ' + label)


OPT_IN = 'IOS_DISTRIBUTION_OPT_IN'
ALL_KEYS = dict.fromkeys(SIGNING_KEYS, 'present')


class SigningModeTest(unittest.TestCase):
    def test_no_secrets_is_unsigned(self): self.assertEqual(signing_mode({}), 'unsigned')

    def test_partial_secrets_fail(self):
        with self.assertRaisesRegex(ValueError, 'Incomplete iOS signing secrets'):
            signing_mode({'ASC_KEY_ID': 'present', OPT_IN: 'true'})

    def test_all_secrets_with_explicit_opt_in_allow_signing(self):
        self.assertEqual(signing_mode(dict(ALL_KEYS, **{OPT_IN: 'true'})), 'signed')

    # REGRESSION (was test_all_secrets_allow_signing): secrets alone must never
    # authorise distribution. Presence of any signing material without the exact
    # opt-in fails closed instead of silently producing an unsigned archive.
    def test_all_secrets_without_opt_in_fail_closed(self):
        with self.assertRaisesRegex(ValueError, 'IOS_DISTRIBUTION_OPT_IN'):
            signing_mode(dict(ALL_KEYS))

    def test_single_signing_material_without_opt_in_fails_closed(self):
        with self.assertRaisesRegex(ValueError, 'IOS_DISTRIBUTION_OPT_IN'):
            signing_mode({'ASC_KEY_ID': 'present'})

    def test_opt_in_without_material_fails_closed(self):
        with self.assertRaisesRegex(ValueError, 'Incomplete iOS signing secrets'):
            signing_mode({OPT_IN: 'true'})

    def test_only_exact_true_grants_consent(self):
        for value in ('TRUE', 'True', 'yes', '1', 'true ', '', 'false', None):
            with self.subTest(value=value):
                # Material present + non-exact consent => fail closed.
                with self.assertRaisesRegex(ValueError, 'IOS_DISTRIBUTION_OPT_IN'):
                    signing_mode(dict(ALL_KEYS, **{OPT_IN: value}))
                # No material + non-exact consent => still honestly unsigned.
                self.assertEqual(signing_mode({OPT_IN: value}), 'unsigned')

    def test_simulator_only_rejects_distribution_even_when_configured(self):
        with self.assertRaisesRegex(ValueError, 'CI_SIMULATOR_ONLY'):
            signing_mode(dict(ALL_KEYS, **{OPT_IN: 'true', 'CI_SIMULATOR_ONLY': 'true'}))

    def test_simulator_only_still_allows_unsigned_archive(self):
        self.assertEqual(signing_mode({'CI_SIMULATOR_ONLY': 'true'}), 'unsigned')


class ArchiveMainCleanupTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = pathlib.Path(temporary.name)
        self.home = self.root / 'home'
        self.home.mkdir()
        self.runner_temp = self.root / 'runner-temp'
        self.runner_temp.mkdir()
        self.output = self.root / 'github-output.txt'
        self.env = dict(SIGNING_ENV,
                        RUNNER_TEMP=str(self.runner_temp),
                        GITHUB_OUTPUT=str(self.output),
                        IOS_DISTRIBUTION_OPT_IN='true')
        self.process = FakeProcess()
        self.installed = (self.home / PROFILE_PATH_PART
                          / ('review-' + PROFILE['UUID'] + '.mobileprovision'))

    def main(self, env=None):
        with mock.patch.dict(os.environ, env if env is not None else self.env, clear=True), \
                mock.patch.object(pathlib.Path, 'home', return_value=self.home), \
                mock.patch.object(archive_ios, 'subprocess', self.process), \
                mock.patch.object(archive_ios, 'secrets',
                                  types.SimpleNamespace(token_urlsafe=lambda size: KEYCHAIN_PASSWORD)):
            archive_ios.main()

    def guard(self, env):
        """Run the CLI guard with the same hermetic patches as ``main``.

        The environment is injected with ``patch.dict(clear=True)``; the guard
        itself no longer wraps or rewrites os.environ.
        """
        with mock.patch.dict(os.environ, env, clear=True), \
                mock.patch.object(pathlib.Path, 'home', return_value=self.home), \
                mock.patch.object(archive_ios, 'subprocess', self.process), \
                mock.patch.object(archive_ios, 'secrets',
                                  types.SimpleNamespace(token_urlsafe=lambda size: KEYCHAIN_PASSWORD)):
            return archive_ios.archive_with_cli_guard()

    def calls(self, label):
        return [argv for argv, _ in self.process.run_calls
                if FakeProcess.label(argv) == label]

    def output_text(self):
        return self.output.read_text(encoding='utf-8')

    def detail(self, error):
        notes = getattr(error, '__notes__', [])
        failures = getattr(error, 'failures', None) or getattr(error, 'cleanup_failures', ())
        rendered = ' '.join(n + ' ' for n in notes)
        rendered += ' '.join(label + ' (' + kind + ')' for label, kind in failures)
        return rendered

    # ---------- unchanged signing modes ----------

    def test_unsigned_archive_runs_no_signing_state(self):
        self.main({'RUNNER_TEMP': str(self.runner_temp), 'GITHUB_OUTPUT': str(self.output)})
        self.assertEqual(self.process.labels, ['build-archive'])
        argv = self.calls('build-archive')[0]
        self.assertEqual(argv[-2:], ('CODE_SIGNING_ALLOWED=NO', 'archive'))
        self.assertEqual(self.output_text(), 'signed=false\n')
        self.assertEqual(self.process.run_calls[0][1]['check'], True)
        self.assertFalse(self.installed.exists())

    def test_signed_archive_exports_and_cleans_up(self):
        seen = {}

        def inspect_build(argv):
            seen['profile_during_build'] = self.installed.read_bytes()

        self.process.hook('build-archive', inspect_build)
        self.main()
        self.assertEqual(seen['profile_during_build'], b'synthetic-profile')
        self.assertIn('export-archive', self.process.labels)
        self.assertEqual(self.output_text(), 'signed=true\n')
        self.assertFalse(self.installed.exists())
        self.assertEqual(list(self.runner_temp.iterdir()), [])
        keychains = self.calls('create-keychain')[0]
        self.assertEqual(keychains[2:4], ('-p', KEYCHAIN_PASSWORD))
        self.assertTrue(keychains[-1].startswith(str(self.runner_temp)))
        self.assertEqual(len(self.calls('delete-keychain')), 1)
        self.assertEqual(len(self.calls('write-search-list')), 2)

    def test_signed_archive_keeps_secrets_out_of_argv_and_child_env(self):
        env = dict(self.env,
                   MOBILE_PRODUCTION_ENV='synthetic-mobile-env',
                   GOOGLE_SERVICE_INFO_PLIST_BASE64='c3ludGhldGljLXBsaXN0',
                   KEEP_ME='visible')
        self.main(env)
        credential_keys = ('ASC_API_KEY_BASE64', 'IOS_CERTIFICATE_BASE64',
                           'IOS_CERTIFICATE_PASSWORD', 'IOS_PROFILE_BASE64',
                           'MOBILE_PRODUCTION_ENV', 'GOOGLE_SERVICE_INFO_PLIST_BASE64')
        secret_values = {env[key] for key in credential_keys if env.get(key)} | {KEYCHAIN_PASSWORD}
        self.assertTrue(self.process.raw_run_calls)
        interactive = 0
        for raw, kwargs in self.process.raw_run_calls:
            for argument in raw:
                for secret in secret_values:
                    self.assertNotIn(secret, str(argument))
            child = kwargs.get('env')
            self.assertIsInstance(child, dict, 'native run must pass an explicit child env')
            for key in archive_ios.CHILD_ENV_STRIPPED:
                self.assertNotIn(key, child)
            self.assertEqual(child.get('KEEP_ME'), 'visible')
            if tuple(raw) == ('security', '-q', '-i'):
                interactive += 1
                self.assertEqual(kwargs.get('text'), True)
        self.assertEqual(interactive, 4, 'create/unlock/import/set-key-partition must use stdin')
        for raw, kwargs in self.process.check_output_calls:
            child = kwargs.get('env')
            self.assertIsInstance(child, dict, 'native check_output must pass an explicit child env')
            for key in archive_ios.CHILD_ENV_STRIPPED:
                self.assertNotIn(key, child)
            self.assertEqual(child.get('KEEP_ME'), 'visible')
        imported = self.calls('import')
        self.assertEqual(len(imported), 1)
        self.assertIn(env['IOS_CERTIFICATE_PASSWORD'], imported[0])
        self.assertIn(KEYCHAIN_PASSWORD, self.calls('create-keychain')[0])
        self.assertIn(KEYCHAIN_PASSWORD, self.calls('unlock-keychain')[0])
        self.assertIn(KEYCHAIN_PASSWORD, self.calls('set-key-partition-list')[0])
        self.assertEqual(self.output_text(), 'signed=true\n')

    def test_certificate_password_control_character_rejected_before_native_work(self):
        env = dict(self.env, IOS_CERTIFICATE_PASSWORD='line1\nline2')
        with self.assertRaisesRegex(ValueError, 'control characters'):
            self.main(env)
        self.assertEqual(self.process.raw_run_calls, [])
        self.assertEqual(self.process.check_output_calls, [])
        self.assertEqual(self.process.labels, [])

    def test_signed_archive_args_and_export_options_match_customer_contract(self):
        seen = {}

        def capture_export_options(argv):
            options = pathlib.Path(argv[argv.index('-exportOptionsPlist') + 1])
            seen['options'] = plistlib.loads(options.read_bytes())
            seen['export_argv'] = argv

        self.process.hook('export-archive', capture_export_options)
        self.main()

        build = self.calls('build-archive')[0]
        auth_key = build[build.index('-authenticationKeyPath') + 1]
        self.assertTrue(auth_key.endswith('AuthKey_ABCDE12345.p8'))
        self.assertEqual(build[build.index('-authenticationKeyID') + 1], 'ABCDE12345')
        self.assertEqual(build[build.index('-authenticationKeyIssuerID') + 1],
                         '11111111-2222-3333-4444-555555555555')
        self.assertIn('DEVELOPMENT_TEAM=ABCDE12345', build)
        self.assertIn('CODE_SIGN_STYLE=Manual', build)
        self.assertIn('CODE_SIGN_IDENTITY=Apple Distribution', build)
        self.assertIn('PROVISIONING_PROFILE_SPECIFIER=11111111-2222-3333-4444-555555555555', build)

        export = self.calls('export-archive')[0]
        self.assertEqual(export[:2], ('xcodebuild', '-exportArchive'))
        self.assertIn('-archivePath', export)
        self.assertEqual(export[export.index('-exportPath') + 1], 'build/ipa')

        self.assertEqual(seen['options'], {
            'method': 'app-store-connect',
            'destination': 'export',
            'teamID': 'ABCDE12345',
            'signingStyle': 'manual',
            'signingCertificate': 'Apple Distribution',
            'provisioningProfiles': {'com.burgonomics': '11111111-2222-3333-4444-555555555555'},
        })
        self.assertEqual(seen['export_argv'], export)

        for argv, _ in self.process.run_calls:
            joined = ' '.join(argv)
            for upload in ('altool', 'notarytool', 'upload', 'publish', 'deliver', '--store'):
                self.assertNotIn(upload, joined)

    def test_unsigned_archive_never_uses_signing_or_store_commands(self):
        self.main({'RUNNER_TEMP': str(self.runner_temp), 'GITHUB_OUTPUT': str(self.output)})
        for argv, _ in self.process.run_calls:
            joined = ' '.join(argv)
            for forbidden in ('-exportArchive', 'security', 'altool', 'notarytool',
                              'upload', 'publish', 'deliver', '--store'):
                self.assertNotIn(forbidden, joined)

    # ---------- primary error preserved, cleanup failures attached ----------

    def test_restore_failure_after_build_failure_preserves_primary(self):
        primary = subprocess.CalledProcessError(65, ['xcodebuild', 'archive'])
        self.process.fail('build-archive', primary)
        self.process.fail('write-search-list',
                          subprocess.CalledProcessError(44, ['security', 'list-keychains']),
                          occurrence=2)
        with self.assertRaises(subprocess.CalledProcessError) as caught:
            self.main()
        self.assertIs(caught.exception, primary)
        self.assertIn('restore-keychain-search-list (CalledProcessError)',
                      self.detail(caught.exception))
        self.assertEqual(len(self.calls('delete-keychain')), 1)
        self.assertFalse(self.installed.exists())
        self.assertIn('write-search-list', self.process.labels)
        self.assertGreater(self.process.labels.index('delete-keychain'),
                           self.process.labels.index('write-search-list'))

    def test_restore_failure_after_success_fails_closed(self):
        self.process.fail('write-search-list',
                          subprocess.CalledProcessError(44, ['security', 'list-keychains']),
                          occurrence=2)
        with self.assertRaises(archive_ios.CleanupError) as caught:
            self.main()
        self.assertEqual(caught.exception.failures,
                         (('restore-keychain-search-list', 'CalledProcessError'),))
        self.assertIn('restore-keychain-search-list (CalledProcessError)',
                      str(caught.exception))
        self.assertIn('build-archive', self.process.labels)
        self.assertIn('export-archive', self.process.labels)
        self.assertEqual(len(self.calls('delete-keychain')), 1)
        self.assertFalse(self.installed.exists())
        self.assertFalse(self.output.exists())

    def test_delete_failure_still_removes_profile(self):
        self.process.exit_with('delete-keychain', 51)
        with self.assertRaises(archive_ios.CleanupError):
            self.main()
        self.assertEqual(len(self.calls('delete-keychain')), 1)
        self.assertFalse(self.installed.exists())
        self.assertFalse(self.output.exists())

    def test_delete_failure_fails_closed_without_leaking_arguments(self):
        self.process.exit_with('delete-keychain', 51)
        with self.assertRaises(archive_ios.CleanupError) as caught:
            self.main()
        self.assertEqual(caught.exception.failures,
                         (('delete-keychain', 'CalledProcessError'),))
        message = str(caught.exception)
        self.assertIn('delete-keychain (CalledProcessError)', message)
        command = self.calls('create-keychain')[0]
        for secret in (KEYCHAIN_PASSWORD, SIGNING_ENV['IOS_CERTIFICATE_PASSWORD'],
                       SIGNING_ENV['ASC_KEY_ID'], command[-1], 'synthetic'):
            self.assertNotIn(secret, message)
        self.assertFalse(self.installed.exists())

    def test_delete_oserror_fails_closed(self):
        self.process.fail('delete-keychain', OSError(5, 'synthetic'))
        with self.assertRaises(archive_ios.CleanupError) as caught:
            self.main()
        self.assertEqual(caught.exception.failures, (('delete-keychain', 'OSError'),))

    def test_unlink_failure_fails_closed(self):
        with mock.patch.object(pathlib.Path, 'unlink', side_effect=OSError(5, 'synthetic')):
            with self.assertRaises(archive_ios.CleanupError) as caught:
                self.main()
        self.assertEqual(caught.exception.failures,
                         (('remove-provisioning-profile', 'OSError'),))

    def test_cleanup_cancellation_continues_remaining_steps_and_returns_it(self):
        class Cancelled(BaseException):
            pass

        profile = self.root / 'owned-profile'
        profile.write_bytes(b'profile')
        calls = []

        def restore():
            calls.append('restore')
            raise Cancelled('stop')

        failures, cancellation = archive_ios.release_signing_state(
            restore, None, self.runner_temp, profile)
        self.assertEqual(calls, ['restore'])
        self.assertEqual(failures, (('restore-keychain-search-list', 'Cancelled'),))
        self.assertIsInstance(cancellation, Cancelled)
        self.assertFalse(profile.exists())

    def test_cleanup_cancellation_does_not_replace_primary_or_skip_later(self):
        class Cancelled(BaseException):
            pass

        primary = subprocess.CalledProcessError(65, ['xcodebuild', 'archive'])
        self.process.fail('build-archive', primary)

        def cancel_delete(*args, **kwargs):
            raise Cancelled('stop')

        with mock.patch.object(archive_ios, 'delete_owned_keychain', cancel_delete):
            with self.assertRaises(subprocess.CalledProcessError) as caught:
                self.main()
        self.assertIs(caught.exception, primary)
        self.assertIn(('delete-keychain', 'Cancelled'), caught.exception.cleanup_failures)
        self.assertFalse(self.installed.exists())

    def test_cleanup_cancellation_after_success_is_reraised(self):
        class Cancelled(BaseException):
            pass

        with mock.patch.object(archive_ios, 'remove_owned_profile',
                               side_effect=Cancelled('stop')):
            with self.assertRaises(Cancelled):
                self.main()

    def test_write_claimed_profile_loops_until_all_bytes_written(self):
        path = self.root / 'short-write.bin'
        descriptor = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        real_write = os.write

        def short_write(fd, data):
            return real_write(fd, bytes(data)[:2])

        with mock.patch.object(archive_ios.os, 'write', side_effect=short_write):
            archive_ios.write_claimed_profile(descriptor, b'abcdefgh')
        self.assertEqual(path.read_bytes(), b'abcdefgh')

    def test_write_claimed_profile_zero_write_raises_and_closes(self):
        path = self.root / 'zero-write.bin'
        descriptor = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with mock.patch.object(archive_ios.os, 'write', return_value=0):
            with self.assertRaisesRegex(OSError, 'short write'):
                archive_ios.write_claimed_profile(descriptor, b'abcdef')
        with self.assertRaises(OSError):
            os.fstat(descriptor)

    def test_all_cleanups_attempted_when_each_fails(self):
        primary = OSError('synthetic')
        self.process.fail('write-search-list', primary, occurrence=1)
        self.process.fail('write-search-list', OSError('synthetic'), occurrence=2)
        self.process.exit_with('delete-keychain', 51)
        with mock.patch.object(pathlib.Path, 'unlink', side_effect=OSError(5, 'synthetic')) as unlink:
            with self.assertRaises(OSError) as caught:
                self.main()
        self.assertIs(caught.exception, primary)
        self.assertEqual(caught.exception.cleanup_failures,
                         (('restore-keychain-search-list', 'OSError'),
                          ('delete-keychain', 'CalledProcessError'),
                          ('remove-provisioning-profile', 'OSError')))
        self.assertEqual(len(self.calls('write-search-list')), 2)
        self.assertEqual(len(self.calls('delete-keychain')), 1)
        self.assertEqual(unlink.call_count, 1)
        self.assertTrue(unlink.call_args.kwargs.get('missing_ok'))
        self.assertIn('remove-provisioning-profile (OSError)', self.detail(caught.exception))

    def test_failing_stderr_diagnostic_does_not_mask_primary_or_skip_cleanup(self):
        primary = subprocess.CalledProcessError(65, ['xcodebuild', 'archive'])
        self.process.fail('build-archive', primary)
        self.process.fail('write-search-list',
                          subprocess.CalledProcessError(44, ['security', 'list-keychains']),
                          occurrence=2)

        class BrokenStream:
            def write(self, text): raise OSError(9, 'synthetic')
            def flush(self): raise OSError(9, 'synthetic')

        with mock.patch.object(archive_ios.sys, 'stderr', BrokenStream()):
            with self.assertRaises(subprocess.CalledProcessError) as caught:
                self.main()
        self.assertIs(caught.exception, primary)
        self.assertEqual(len(self.calls('delete-keychain')), 1)
        self.assertFalse(self.installed.exists())

    def test_temporary_directory_cleanup_failure_keeps_earlier_archive_error(self):
        primary = subprocess.CalledProcessError(65, ['xcodebuild', 'archive'])
        self.process.fail('build-archive', primary)
        with mock.patch.object(archive_ios, 'remove_signing_directory',
                               side_effect=OSError(39, 'synthetic')):
            with self.assertRaises(subprocess.CalledProcessError) as caught:
                self.main()
        self.assertIs(caught.exception, primary)
        self.assertIn('remove-signing-temporary-directory (OSError)',
                      self.detail(caught.exception))
        self.assertFalse(self.installed.exists())

    def test_temporary_directory_cleanup_failure_after_success_fails_closed(self):
        with mock.patch.object(archive_ios, 'remove_signing_directory',
                               side_effect=OSError(39, 'synthetic')):
            with self.assertRaises(archive_ios.CleanupError) as caught:
                self.main()
        self.assertEqual(caught.exception.failures,
                         (('remove-signing-temporary-directory', 'OSError'),))
        self.assertIn('remove-signing-temporary-directory (OSError)', str(caught.exception))
        self.assertFalse(self.output.exists())
        self.assertFalse(self.installed.exists())

    def test_temporary_directory_failure_joins_other_cleanup_failures(self):
        self.process.exit_with('delete-keychain', 51)
        with mock.patch.object(archive_ios, 'remove_signing_directory',
                               side_effect=OSError(39, 'synthetic')):
            with self.assertRaises(archive_ios.CleanupError) as caught:
                self.main()
        self.assertEqual(caught.exception.failures,
                         (('delete-keychain', 'CalledProcessError'),
                          ('remove-signing-temporary-directory', 'OSError')))
        self.assertIn('delete-keychain (CalledProcessError)', str(caught.exception))
        self.assertIn('remove-signing-temporary-directory (OSError)', str(caught.exception))
        self.assertFalse(self.installed.exists())
        self.assertFalse(self.output.exists())

    def test_temporary_directory_failure_appends_to_primary_cleanup_failures(self):
        primary = subprocess.CalledProcessError(65, ['xcodebuild', 'archive'])
        self.process.fail('build-archive', primary)
        self.process.exit_with('delete-keychain', 51)
        with mock.patch.object(archive_ios, 'remove_signing_directory',
                               side_effect=OSError(39, 'synthetic')):
            with self.assertRaises(subprocess.CalledProcessError) as caught:
                self.main()
        self.assertIs(caught.exception, primary)
        # The outer teardown must extend, not replace, the inner cleanup report.
        self.assertEqual(caught.exception.cleanup_failures,
                         (('delete-keychain', 'CalledProcessError'),
                          ('remove-signing-temporary-directory', 'OSError')))
        detail = self.detail(caught.exception)
        self.assertIn('delete-keychain (CalledProcessError)', detail)
        self.assertIn('remove-signing-temporary-directory (OSError)', detail)
        self.assertEqual(caught.exception.returncode, 65)
        self.assertFalse(self.installed.exists())

    # ---------- ownership ----------

    def test_early_failure_leaves_no_cleanup(self):
        self.process.profile = dict(PROFILE,
                                    Entitlements={'application-identifier': 'OTHER.com.burgonomics',
                                                  'aps-environment': 'production'})
        with self.assertRaisesRegex(ValueError, 'Distribution profile'):
            self.main()
        self.assertEqual(self.calls('create-keychain'), [])
        self.assertEqual(self.calls('write-search-list'), [])
        self.assertEqual(self.calls('delete-keychain'), [])
        self.assertFalse(self.installed.exists())

    def test_partial_profile_write_is_removed(self):
        def partial_write(descriptor, data):
            handle = os.fdopen(descriptor, 'wb')
            try:
                handle.write(data[:4])
                handle.flush()
            finally:
                handle.close()
            raise OSError(28, 'synthetic')

        with mock.patch.object(archive_ios, 'write_claimed_profile', partial_write):
            with self.assertRaises(OSError) as caught:
                self.main()
        self.assertEqual(caught.exception.errno, 28)
        self.assertEqual(self.calls('create-keychain'), [])
        self.assertEqual(self.calls('write-search-list'), [])
        self.assertFalse(self.installed.exists())

    def test_existing_profile_is_refused_unchanged(self):
        self.installed.parent.mkdir(parents=True)
        self.installed.write_bytes(b'preexisting-owner')
        with self.assertRaisesRegex(ValueError, 'Refusing to overwrite existing provisioning profile'):
            self.main()
        self.assertEqual(self.installed.read_bytes(), b'preexisting-owner')
        self.assertEqual(self.calls('create-keychain'), [])
        self.assertEqual(self.calls('write-search-list'), [])
        self.assertEqual(self.process.labels.count('build-archive'), 0)

    def test_concurrently_created_profile_is_refused_and_kept(self):
        def create_competitor(argv):
            self.installed.parent.mkdir(parents=True, exist_ok=True)
            self.installed.write_bytes(b'concurrent-owner')

        self.process.hook('decode-profile', create_competitor)
        with self.assertRaisesRegex(ValueError, 'Refusing to overwrite existing provisioning profile'):
            self.main()
        self.assertEqual(self.installed.read_bytes(), b'concurrent-owner')
        self.assertEqual(self.calls('create-keychain'), [])
        self.assertEqual(self.calls('write-search-list'), [])

    def test_partial_search_list_change_still_restores(self):
        self.process.fail('write-search-list',
                          subprocess.CalledProcessError(44, ['security', 'list-keychains']))
        with self.assertRaises(subprocess.CalledProcessError):
            self.main()
        self.assertEqual(len(self.calls('write-search-list')), 2)
        self.assertEqual(self.calls('build-archive'), [])

    def test_partial_keychain_create_still_deletes_owned_path(self):
        primary = subprocess.CalledProcessError(1, ['security', 'create-keychain'])
        self.process.fail('create-keychain', primary)
        with self.assertRaises(subprocess.CalledProcessError) as caught:
            self.main()
        self.assertIs(caught.exception, primary)
        deletes = self.calls('delete-keychain')
        self.assertEqual(len(deletes), 1)
        self.assertTrue(deletes[0][-1].startswith(str(self.runner_temp)))
        self.assertTrue(deletes[0][-1].endswith('signing.keychain-db'))
        self.assertFalse(self.installed.exists())

    def test_keychain_deletion_refuses_paths_outside_owned_directory(self):
        outside = self.root / 'preexisting.keychain-db'
        outside.write_bytes(b'preexisting-keychain')
        failures, cancellation = archive_ios.release_signing_state(
            None, str(outside), self.runner_temp, None)
        self.assertEqual(failures, (('delete-keychain', 'ValueError'),))
        self.assertIsNone(cancellation)
        self.assertEqual(outside.read_bytes(), b'preexisting-keychain')
        self.assertEqual(self.process.labels, [])

    # ---------- path-derived input validation (before any native work) ----------

    def assert_rejected_before_native_work(self, env, pattern):
        """A rejected identifier must fail before tempdir/subprocess/keychain work."""
        with mock.patch.object(archive_ios, 'OwnedSigningDirectory') as tempdir:
            with self.assertRaisesRegex(ValueError, pattern):
                self.main(env)
        tempdir.assert_not_called()
        self.assertEqual(self.process.labels, [])
        self.assertFalse(self.installed.exists())

    def test_traversal_in_asc_key_id_is_rejected_before_native_work(self):
        for value in ('../../evil', 'a/b', '..', '/etc/passwd', 'KEYID123 ',
                      'keyid123', 'SHORTID', 'A' * 11, ''):
            with self.subTest(value=value):
                self.process.labels.clear()
                self.assert_rejected_before_native_work(
                    dict(self.env, ASC_KEY_ID=value), 'ASC_KEY_ID')

    def test_non_conforming_team_id_is_rejected_before_native_work(self):
        for value in ('TEAM123', 'team123', 'SYNTHTEAM12', 'SYNTHTEAM1234', '../evil', ''):
            with self.subTest(value=value):
                self.process.labels.clear()
                self.assert_rejected_before_native_work(
                    dict(self.env, APPLE_TEAM_ID=value), 'APPLE_TEAM_ID')

    def test_malformed_issuer_uuid_is_rejected_before_native_work(self):
        for value in ('not-a-uuid', 'synthetic-issuer-id', '../../evil',
                      '11111111-2222-3333-4444-55555555555', ''):
            with self.subTest(value=value):
                self.process.labels.clear()
                self.assert_rejected_before_native_work(
                    dict(self.env, ASC_ISSUER_ID=value), 'ASC_ISSUER_ID')

    def test_valid_identifiers_are_accepted(self):
        self.main(dict(self.env, ASC_KEY_ID='ABCDE12345', APPLE_TEAM_ID='ABCDE12345',
                       ASC_ISSUER_ID='11111111-2222-3333-4444-555555555555'))
        self.assertIn('build-archive', self.process.labels)
        build = self.calls('build-archive')[0]
        self.assertEqual(build[build.index('-authenticationKeyID') + 1], 'ABCDE12345')
        self.assertIn('DEVELOPMENT_TEAM=ABCDE12345', build)

    def test_profile_uuid_traversal_is_rejected_after_decode_before_install(self):
        # The UUID is only knowable after the CMS decode, so the command is
        # allowed to run; nothing may follow that derives a path from it.
        self.process.profile = dict(PROFILE, UUID='../../evil')
        with self.assertRaisesRegex(ValueError, 'provisioning profile UUID'):
            self.main()
        self.assertIn('decode-profile', self.process.labels)
        for label in ('create-keychain', 'unlock-keychain', 'import',
                      'write-search-list', 'build-archive', 'export-archive'):
            self.assertEqual(self.calls(label), [], 'must not run after UUID rejection')
        self.assertEqual(list(self.runner_temp.iterdir()), [])

    def test_profile_uuid_with_path_separator_is_rejected(self):
        self.process.profile = dict(PROFILE, UUID='abc/def')
        with self.assertRaisesRegex(ValueError, 'provisioning profile UUID'):
            self.main()
        self.assertEqual(self.calls('create-keychain'), [])

    def test_profile_uuid_missing_is_rejected(self):
        self.process.profile = {'Entitlements': PROFILE['Entitlements']}
        with self.assertRaisesRegex(ValueError, 'provisioning profile UUID'):
            self.main()
        self.assertEqual(self.calls('create-keychain'), [])

    # ---------- CLI boundary: fixed labels, no argv ----------

    def test_cli_boundary_never_prints_called_process_argv(self):
        # A native failure carries the real argv, which contains the keychain
        # password and certificate password. The CLI boundary must emit fixed
        # type/stage labels only.
        argv_secret = 'SENTINEL-ARGV-SECRET-do-not-print'
        primary = subprocess.CalledProcessError(
            65, ['security', 'import', '-P', argv_secret, '-k', KEYCHAIN_PASSWORD])
        self.process.fail('import', primary)
        stderr = io.StringIO()
        with mock.patch.object(archive_ios.sys, 'stderr', stderr):
            with mock.patch.object(archive_ios.sys, 'argv', ['archive_ios.py']):
                code = self.guard(self.env)
        rendered = stderr.getvalue()
        self.assertEqual(code, 1)
        for secret in (argv_secret, KEYCHAIN_PASSWORD, SIGNING_ENV['IOS_CERTIFICATE_PASSWORD'],
                       SIGNING_ENV['ASC_KEY_ID'], SIGNING_ENV['APPLE_TEAM_ID']):
            self.assertNotIn(secret, rendered)
        self.assertNotIn('security import', rendered)
        # Fixed, machine-checkable labels survive.
        self.assertIn('signing', rendered)
        self.assertIn('CalledProcessError', rendered)

    def test_cli_boundary_reports_stage_label_for_signing_rejection(self):
        stderr = io.StringIO()
        with mock.patch.object(archive_ios.sys, 'stderr', stderr):
            # Material present, no opt-in: rejected before any native work.
            code = self.guard({'RUNNER_TEMP': str(self.runner_temp),
                               'GITHUB_OUTPUT': str(self.output),
                               **SIGNING_ENV})
        self.assertEqual(code, 1)
        rendered = stderr.getvalue()
        self.assertIn('ios-signing-consent', rendered)
        self.assertIn('ValueError', rendered)
        for secret in (SIGNING_ENV['IOS_CERTIFICATE_PASSWORD'], SIGNING_ENV['ASC_KEY_ID']):
            self.assertNotIn(secret, rendered)
        self.assertEqual(self.process.labels, [], 'rejection must precede native work')

    def test_cli_boundary_keeps_original_exception_observable(self):
        # The CLI converts it to an exit code, but main() still raises the very
        # same object so in-process callers and tests keep full diagnostics.
        primary = subprocess.CalledProcessError(65, ['security', 'import', '-P', 'SENTINEL'])
        self.process.fail('import', primary)
        with mock.patch.object(archive_ios.sys, 'stderr', io.StringIO()):
            with self.assertRaises(subprocess.CalledProcessError) as caught:
                self.main()
        self.assertIs(caught.exception, primary)
        self.assertEqual(caught.exception.returncode, 65)

    def test_cli_success_returns_zero(self):
        with mock.patch.object(archive_ios.sys, 'stderr', io.StringIO()):
            self.assertEqual(self.guard(self.env), 0)

    def test_trailing_newline_in_identifiers_is_rejected(self):
        # `re.match` with a trailing `$` accepts one trailing newline, so an
        # otherwise-valid value plus '\n' passed validation. Each identifier
        # must be matched in full.
        for field, valid in (('ASC_KEY_ID', 'ABCDE12345'),
                             ('APPLE_TEAM_ID', 'ABCDE12345'),
                             ('ASC_ISSUER_ID', '11111111-2222-3333-4444-555555555555')):
            with self.subTest(field=field):
                self.process.labels.clear()
                self.assert_rejected_before_native_work(
                    dict(self.env, **{field: valid + '\n'}), field)

    def test_trailing_newline_in_profile_uuid_is_rejected(self):
        self.process.profile = dict(
            PROFILE, UUID='11111111-2222-3333-4444-555555555555\n')
        with self.assertRaisesRegex(ValueError, 'provisioning profile UUID'):
            self.main()
        self.assertIn('decode-profile', self.process.labels)
        self.assertEqual(self.calls('create-keychain'), [])

    def test_cli_boundary_sanitizes_timeout_with_argv(self):
        timeout = subprocess.TimeoutExpired(
            ['security', 'import', '-P', 'SENTINEL-TIMEOUT-SECRET'], 900)
        self.process.fail('import', timeout)
        stderr = io.StringIO()
        with mock.patch.object(archive_ios.sys, 'stderr', stderr):
            code = self.guard(self.env)
        rendered = stderr.getvalue()
        self.assertEqual(code, 1)
        self.assertNotIn('SENTINEL-TIMEOUT-SECRET', rendered)
        self.assertNotIn('security import', rendered)
        self.assertIn('TimeoutExpired', rendered)

    def test_cli_boundary_sanitizes_unexpected_ordinary_exception(self):
        # An unexpected ordinary Exception can carry argv/text too; the boundary
        # must still emit fixed labels only.
        exploding = RuntimeError("boom: ['security','import','-P','SENTINEL-RUNTIME-SECRET']")
        self.process.fail('import', exploding)
        stderr = io.StringIO()
        with mock.patch.object(archive_ios.sys, 'stderr', stderr):
            code = self.guard(self.env)
        rendered = stderr.getvalue()
        self.assertEqual(code, 1)
        self.assertNotIn('SENTINEL-RUNTIME-SECRET', rendered)
        self.assertNotIn('boom', rendered)
        self.assertIn('RuntimeError', rendered)

    def test_cli_boundary_does_not_swallow_cancellation(self):
        # BaseException / cancellation must propagate, not become an exit code.
        class Cancelled(BaseException):
            pass

        self.process.fail('import', Cancelled('cancel'))
        with mock.patch.object(archive_ios.sys, 'stderr', io.StringIO()):
            with self.assertRaises(Cancelled):
                self.guard(self.env)

    # ---------- exact previous search list ----------

    def test_restore_reuses_exact_previous_argv_with_spaces(self):
        self.process.search_list = ('"/Users/tester/Library/Keychains/login.keychain-db" '
                                    '"/Users/tester/Other Keychains/work.keychain-db"')
        self.main()
        expected = ('security', 'list-keychains', '-d', 'user', '-s',
                    '/Users/tester/Library/Keychains/login.keychain-db',
                    '/Users/tester/Other Keychains/work.keychain-db')
        restore = self.calls('write-search-list')[1]
        self.assertEqual(restore, expected)
        mutation = self.calls('write-search-list')[0]
        self.assertEqual(mutation[:5], expected[:5])
        self.assertTrue(mutation[5].endswith('signing.keychain-db'))
        self.assertEqual(mutation[6:], expected[5:])

    def test_empty_previous_search_list_is_restored_not_skipped(self):
        self.process.search_list = ''
        self.main()
        self.assertEqual(self.calls('write-search-list')[0][:-1],
                         ('security', 'list-keychains', '-d', 'user', '-s'))
        self.assertEqual(self.calls('write-search-list')[1],
                         ('security', 'list-keychains', '-d', 'user', '-s'))


class VersionOverrideTest(unittest.TestCase):
    def test_absent_env_means_no_override(self):
        self.assertEqual(archive_ios.version_overrides({}), [])

    def test_valid_overrides_become_xcodebuild_settings(self):
        env = {'CURRENT_PROJECT_VERSION': '42', 'MARKETING_VERSION': '1.2.3'}
        self.assertEqual(
            archive_ios.version_overrides(env),
            ['CURRENT_PROJECT_VERSION=42', 'MARKETING_VERSION=1.2.3'],
        )

    def test_malformed_build_number_is_refused(self):
        for bad in ('0', '-1', '1.5', '42 ', 'x42'):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    archive_ios.version_overrides({'CURRENT_PROJECT_VERSION': bad})

    def test_malformed_marketing_version_is_refused(self):
        with self.assertRaises(ValueError):
            archive_ios.version_overrides({'MARKETING_VERSION': '1.2'})

    def test_non_ascii_unicode_digits_are_refused(self):
        for bad in ('١٢', '１２'):
            with self.subTest(build=bad):
                with self.assertRaises(ValueError):
                    archive_ios.version_overrides({'CURRENT_PROJECT_VERSION': bad})
        for bad in ('١.٢.٣', '１.２.３'):
            with self.subTest(marketing=bad):
                with self.assertRaises(ValueError):
                    archive_ios.version_overrides({'MARKETING_VERSION': bad})

    def test_called_process_error_labels_xcodebuild_as_archive_and_security_as_signing(self):
        self.assertEqual(
            archive_ios.failure_label(
                subprocess.CalledProcessError(65, ['xcodebuild', 'archive'])),
            ('ios-archive', 'CalledProcessError'),
        )
        self.assertEqual(
            archive_ios.failure_label(
                subprocess.CalledProcessError(65, ['security', 'import', '-P', 'x'])),
            ('ios-signing', 'CalledProcessError'),
        )

    def test_cli_args_translate_to_env(self):
        env = archive_ios.apply_version_cli_args(
            ['--current-project-version=9', '--marketing-version', '2.0.0', '--other'], {})
        self.assertEqual(env['CURRENT_PROJECT_VERSION'], '9')
        self.assertEqual(env['MARKETING_VERSION'], '2.0.0')
        with self.assertRaises(ValueError):
            archive_ios.apply_version_cli_args(['--current-project-version'], {})


if __name__ == '__main__':
    unittest.main()
