/**
 * Gives the packaged macOS app a valid ad-hoc seal, and refuses to ship one that is not valid.
 *
 * ## The bug this exists for
 *
 * Issue #66: the 2.0.5 arm64 DMG launched to "the application is damaged" on macOS 27, with
 * Gatekeeper assessment already disabled — so this was a structural failure, not a policy one:
 *
 *     codesign --verify --deep --strict "Chat On Steroids.app"
 *     -> code has no resources but signature indicates they must be present
 *     codesign -dvv -> flags=0x20002(adhoc,linker-signed), Sealed Resources=none
 *
 * `linker-signed` is the giveaway. Every arm64 Mach-O gets an ad-hoc signature from the linker
 * whether anyone asks or not — it is not optional on Apple Silicon. `identity: null` tells
 * electron-builder to skip bundle signing, so the app shipped as a *bundle* carrying signed
 * Mach-Os and no `_CodeSignature/CodeResources`. macOS reads the signature on the executable,
 * looks for the resource seal it implies, finds none, and calls the bundle damaged. There was
 * never an x64-only version of this problem, which is why it appeared with Apple Silicon.
 *
 * ## Why ad-hoc rather than Developer ID
 *
 * The release policy is deliberately unsigned and unnotarized, and this does not change that.
 * An ad-hoc seal carries no Authority and no TeamIdentifier — `codesign -dvv` still reports
 * `Signature=adhoc`, and Gatekeeper still will not vouch for it. What it adds is the resource
 * envelope the executable's own signature already claims exists. The bundle stops contradicting
 * itself; it does not become trusted. Users still clear quarantine as before.
 *
 * ## Why it verifies afterwards
 *
 * The real defect was that nothing checked. The bundle audit asserted the *absence* of a seal, so
 * the broken state was the state the build required, and two releases shipped it. Signing without
 * verifying would leave the same hole one layer along, so a failed verify fails the build.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { assertNoTrustBearingMacCodeSignature } from './macos-audit-utils.mjs';

const UNUSED_MEDIA_PRIVACY_KEYS = [
  'NSCameraUsageDescription',
  'NSMicrophoneUsageDescription',
  'NSAudioCaptureUsageDescription'
];

// This fork: a certificate kept in this Mac's keychain. It gives every build the same designated
// requirement, so macOS keeps the privacy grants across rebuilds. Without it the seal stays ad-hoc.
const LOCAL_IDENTITY = 'CoS Perso Local Build';
// Its own keychain, unlocked with the password generated beside it, so no dialog ever asks for one.
const LOCAL_KEYCHAIN_DIR = path.join(homedir(), '.local/share/cos-perso-signing');

/** Runs a command and returns its combined output, throwing with that output on failure. */
function run(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.error || result.status !== 0) {
    const detail = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
    throw new Error(`${command} ${args.join(' ')} failed: ${detail || result.error?.message || result.signal || result.status}`);
  }
  return result;
}

export default async function sealMacOsBundle(context) {
  if (context.electronPlatformName !== 'darwin') return;

  const appName = `${context.packager.appInfo.productFilename}.app`;
  const app = path.join(context.appOutDir, appName);
  if (!existsSync(app)) throw new Error(`afterPack could not find ${app} to seal`);

  const plist = path.join(app, 'Contents', 'Info.plist');
  const originalPlist = JSON.parse(run('plutil', ['-convert', 'json', '-o', '-', plist]).stdout);
  for (const key of UNUSED_MEDIA_PRIVACY_KEYS) {
    if (Object.hasOwn(originalPlist, key)) run('plutil', ['-remove', key, plist]);
  }

  // Electron's generic app template declares camera/microphone/audio capture even when an app
  // never uses those APIs. CoS denies renderer permission requests and has no media-capture
  // feature, so shipping those declarations is misleading and can make macOS surface unrelated
  // privacy prompts. Keep only privacy declarations for capabilities CoS actually exposes.
  const cleanedPlist = JSON.parse(run('plutil', ['-convert', 'json', '-o', '-', plist]).stdout);
  for (const key of UNUSED_MEDIA_PRIVACY_KEYS) {
    if (Object.hasOwn(cleanedPlist, key)) throw new Error(`afterPack failed to remove unused Info.plist key ${key}`);
  }

  // Electron nests frameworks and helper apps that each need their own signature. Signing only the outer
  // bundle would leave the same self-contradiction one level down. Apple discourages --deep for
  // *distribution* signing, where each nested component wants its own identity and entitlements;
  // for a uniform ad-hoc seal with no entitlements there is nothing to distinguish.
  const keychain = path.join(LOCAL_KEYCHAIN_DIR, 'build.keychain-db');
  const local = existsSync(keychain);
  if (local) run('security', ['unlock-keychain', '-p', readFileSync(path.join(LOCAL_KEYCHAIN_DIR, 'password'), 'utf8').trim(), keychain]);
  run('codesign', ['--force', '--deep', '--sign', local ? LOCAL_IDENTITY : '-', app]);

  // The check the two broken releases did not have. --strict so a seal that merely exists is not
  // mistaken for a seal that is coherent, and --deep so a nested framework cannot be the one
  // thing that is wrong, which is exactly how issue #66 presented.
  run('codesign', ['--verify', '--deep', '--strict', '--verbose=2', app]);

  const shown = run('codesign', ['--display', '--verbose=4', app]);
  // Fail loudly if this ever starts producing a trust-bearing signature. The release notes say
  // unsigned, and an afterPack hook silently turning that into something Gatekeeper vouches for
  // would be a policy change smuggled in as a build step.
  // codesign displays these details on stderr even on success. Use the same
  // stdout+stderr policy as the standalone bundle audit, including TeamIdentifier.
  if (!local) assertNoTrustBearingMacCodeSignature(app, shown, existsSync(path.join(app, 'Contents', '_CodeSignature', 'CodeResources')));

  process.stdout.write(`Sealed ${appName} ${local ? `with ${LOCAL_IDENTITY}` : 'ad-hoc'} and verified its resource envelope.\n`);
}
