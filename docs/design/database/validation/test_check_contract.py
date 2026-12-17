import unittest

from check_contract import verify_operation_mapping


class OperationMappingTest(unittest.TestCase):
    def test_exact_mapping_passes(self):
        verify_operation_mapping({'listEvents','getEvent'},
            '| `listEvents` | `GET /v1/events` | events | notes |\n'
            '| `getEvent` | `GET /v1/events/{id}` | events | notes |\n')

    def test_missing_mapping_fails(self):
        with self.assertRaisesRegex(AssertionError, 'missing='):
            verify_operation_mapping({'listEvents','getEvent'},
                '| `listEvents` | `GET /v1/events` | events | notes |\n')

    def test_stale_mapping_fails(self):
        with self.assertRaisesRegex(AssertionError, 'stale='):
            verify_operation_mapping({'listEvents'},
                '| `listEvents` | `GET /v1/events` | events | notes |\n'
                '| `getEvent` | `GET /v1/events/{id}` | events | notes |\n')

    def test_duplicate_mapping_fails(self):
        with self.assertRaisesRegex(AssertionError, 'duplicate'):
            verify_operation_mapping({'listEvents'},
                '| `listEvents` | `GET /v1/events` | events | notes |\n'
                '| `listEvents` | `GET /v1/events` | events | duplicate |\n')


if __name__ == '__main__':
    unittest.main()
