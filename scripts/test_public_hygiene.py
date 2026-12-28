import unittest

import public_hygiene as guard


class PublicHygiene(unittest.TestCase):
    def test_references(self):
        for value in (
            b"WZRD-" b"FINAL.git",
            b"packages/" b"twzrd-agent-intel/docs/DECISION_OUTCOME_ATTESTATION_V1_SPEC.md",
            b"/home/" b"example/project",
            b"/Users/" b"example/project",
            rb"C:\Users" rb"\example\project",
            b"local/" b"swarm-keys/account.json",
            b"~/.config/" b"solana/id.json",
            b"tmp/" b"signer-keypair.json",
        ):
            with self.subTest(value=value):
                self.assertIsNotNone(guard.violation("README.md", 1, value))
        self.assertIsNone(guard.violation("README.md", 1, b"target/idl/program.json"))


if __name__ == "__main__":
    unittest.main()
