"""Run a Linux suite from its experiment directory, including spawn workers."""
import unittest


if __name__ == "__main__":
    suite = unittest.defaultTestLoader.discover(".")
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    if not result.testsRun or result.skipped or not result.wasSuccessful():
        raise SystemExit("Missing, skipped or failing contract tests")
