// Everything the install dialog needs, decided before anything is stored: unpack, validate the manifest, check every
// file hash, verify the signature, check who may use the id, and work out what the user still has to approve.
import { log } from "../../debug/log";
import {
  checkInstallIdentity,
  parseManifest,
  pendingConsent,
  verifyBundle,
  type BundleIssue,
  type ConsentRequest,
  type ManifestIssue,
  type PluginGrant,
  type PluginManifest,
} from "@postapad/plugin-api";
import type { StoredPlugin } from "../idb";
import type { InstallInput } from "../registry";
import { PackageError, readPackage, type PackageErrorReason, type PluginPackage } from "./package";
import { compareVersions } from "../versions";
import { checkSignature } from "./signature";

export type PrepareFailure =
  | { kind: "package"; reason: PackageErrorReason }
  | { kind: "manifest"; issues: ManifestIssue[] }
  | { kind: "bundle"; issues: BundleIssue[] }
  | { kind: "signature"; reason: "malformed" | "bad-signature" | "unsupported" }
  | { kind: "reserved-id" }
  | { kind: "different-signer" };

export interface Prepared {
  manifest: PluginManifest;
  warnings: ManifestIssue[];
  pkg: PluginPackage;
  signerKey: string | null;
  signedByPostapad: boolean;
  /** The installed copy this would replace. */
  installed: StoredPlugin | undefined;
  /** The package is older than the installed copy: installing it needs the user's confirmation. */
  downgrade: boolean;
  /** Data of an uninstalled plugin of another publisher sits under this id: installing needs the user to delete it. */
  retainedData: boolean;
  /** What is new to this device: not granted yet. */
  consent: ConsentRequest;
  /** The input for `registry.install`. */
  input: InstallInput;
}

export type PrepareResult =
  { ok: true; prepared: Prepared } | { ok: false; failure: PrepareFailure };

export interface PrepareDeps {
  installedPlugin(id: string): Promise<StoredPlugin | undefined>;
  grant(id: string): Promise<PluginGrant | undefined>;
  /** See `PluginRegistry.retainedDataConflict`. */
  retainedDataConflict(id: string, signerKey: string | null): Promise<boolean>;
}

export async function preparePackage(bytes: Uint8Array, deps: PrepareDeps): Promise<PrepareResult> {
  let pkg: PluginPackage;
  log.info("plugin", "install: read package", { bytes: bytes.length });
  try {
    pkg = await readPackage(bytes);
  } catch (e) {
    log.error("plugin", "install: package unreadable", {
      reason: e instanceof PackageError ? e.reason : "corrupt",
      error: e,
    });
    if (e instanceof PackageError)
      return { ok: false, failure: { kind: "package", reason: e.reason } };
    return { ok: false, failure: { kind: "package", reason: "corrupt" } };
  }
  const parsed = parseManifest(pkg.manifest);
  log.info("plugin", "install: manifest", { ok: parsed.ok, files: pkg.files.size });
  if (!parsed.ok) return { ok: false, failure: { kind: "manifest", issues: parsed.errors } };
  const manifest = parsed.manifest;
  const issues = await verifyBundle(manifest, pkg.files);
  log.info("plugin", "install: verify files", { ok: issues.length === 0, issues: issues.length });
  if (issues.length > 0) return { ok: false, failure: { kind: "bundle", issues } };
  const sig = await checkSignature(pkg.manifest, pkg.signature);
  log.info("plugin", "install: signature", {
    ok: sig.ok,
    ...(sig.ok ? { signedByPostapad: sig.signedByPostapad } : { reason: sig.reason }),
  });
  if (!sig.ok) return { ok: false, failure: { kind: "signature", reason: sig.reason } };
  const installed = await deps.installedPlugin(manifest.id);
  const identity = checkInstallIdentity({
    id: manifest.id,
    signerKey: sig.signerKey,
    signedByPostapad: sig.signedByPostapad,
    ...(installed ? { installed: { signerKey: installed.signerKey } } : {}),
  });
  if (!identity.ok) return { ok: false, failure: { kind: identity.reason } };
  const grant = await deps.grant(manifest.id);
  const retainedData = await deps.retainedDataConflict(manifest.id, sig.signerKey);
  const downgrade = !!installed && compareVersions(installed.version, manifest.version) > 0;
  const consent = pendingConsent({ permissions: manifest.permissions, net: manifest.net }, grant);
  log.info("plugin", "install: prepared", {
    id: manifest.id,
    version: manifest.version,
    downgrade,
    retainedData,
  });
  return {
    ok: true,
    prepared: {
      manifest,
      warnings: parsed.warnings,
      pkg,
      signerKey: sig.signerKey,
      signedByPostapad: sig.signedByPostapad,
      installed,
      downgrade,
      retainedData,
      consent,
      input: {
        manifest: pkg.manifest,
        files: pkg.files,
        signerKey: sig.signerKey,
        signedByPostapad: sig.signedByPostapad,
      },
    },
  };
}
