/**
 * Test-run preload (`bunfig.toml`): core tests run the tool pairing check
 * in throw mode (background promotion design 7.2).
 *
 * `toolPairingMode` reads only `MINIMAL_AGENT_DEBUG_PAIRING`, so this flag
 * is on in the core test run and nowhere else. Tests of downstream repos
 * (cli, web, plugins) do not load this file and run in warn mode, like
 * production. A test that needs warn mode sets the variable to `0` while it
 * builds its core, and puts it back after.
 *
 * @module test-utils/debug-pairing
 */

process.env.MINIMAL_AGENT_DEBUG_PAIRING = "1"
