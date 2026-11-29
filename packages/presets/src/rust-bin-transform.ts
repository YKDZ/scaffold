import type {
  PackageContribution,
  PackageTransformContext,
  WorkspaceEnvironment,
  WorkspaceEnvironmentContext,
} from "@boringparts/template";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compareLockPackages(left: unknown, right: unknown): number {
  const leftRec = isRecord(left) ? left : {};
  const rightRec = isRecord(right) ? right : {};
  const leftName = typeof leftRec.name === "string" ? leftRec.name : "";
  const rightName = typeof rightRec.name === "string" ? rightRec.name : "";
  if (leftName !== rightName) {
    return leftName < rightName ? -1 : 1;
  }
  const leftVersion =
    typeof leftRec.version === "string" ? leftRec.version : "";
  const rightVersion =
    typeof rightRec.version === "string" ? rightRec.version : "";
  if (leftVersion !== rightVersion) {
    return leftVersion < rightVersion ? -1 : 1;
  }
  const leftSource = typeof leftRec.source === "string" ? leftRec.source : "";
  const rightSource =
    typeof rightRec.source === "string" ? rightRec.source : "";
  return leftSource < rightSource ? -1 : leftSource > rightSource ? 1 : 0;
}

// Preserve Cargo's canonical multiline array formatting in `[[package]]` stanzas so unflagged `cargo build/test` never dirties `Cargo.lock`.
function rewriteCargoLock(rawLock: string, crateName: string): string {
  const normalized = rawLock.replaceAll("\r\n", "\n");
  const firstPackageMarker = "\n\n[[package]]\n";
  const markerIndex = normalized.indexOf(firstPackageMarker);
  if (markerIndex === -1) {
    return normalized;
  }

  const header = normalized.slice(0, markerIndex);
  const rawBody = normalized.slice(markerIndex + 2).trimEnd();
  const rawStanzas = rawBody.split("\n\n");

  const stanzas = rawStanzas.map((rawStanza) => {
    const parsed = parseToml(rawStanza);
    const pkg =
      Array.isArray(parsed.package) && isRecord(parsed.package[0])
        ? parsed.package[0]
        : {};
    if (pkg.source === undefined && pkg.name === "app") {
      return {
        meta: { ...pkg, name: crateName },
        text: rawStanza.replace(
          /^name = "app"$/mu,
          `name = ${JSON.stringify(crateName)}`,
        ),
      };
    }
    return {
      meta: pkg,
      text: rawStanza,
    };
  });

  stanzas.sort((left, right) => compareLockPackages(left.meta, right.meta));
  return `${[header, ...stanzas.map((stanza) => stanza.text)].join("\n\n")}\n`;
}

/** Rewrites `Cargo.toml` and `Cargo.lock` crate names to the instantiated leaf name. */
export function transformRustBinFiles(
  files: ReadonlyMap<string, PackageContribution>,
  context: PackageTransformContext,
): ReadonlyMap<string, PackageContribution> {
  const nextFiles = new Map(files);
  const crateName = context.instance.leafName;

  const cargoTomlEntry = files.get("Cargo.toml");
  if (cargoTomlEntry !== undefined) {
    const parsed = parseToml(decoder.decode(cargoTomlEntry.content));
    if (isRecord(parsed.package) && parsed.package.name === "app") {
      parsed.package.name = crateName;
    }
    nextFiles.set("Cargo.toml", {
      ...cargoTomlEntry,
      content: encoder.encode(stringifyToml(parsed)),
    });
  }

  const cargoLockEntry = files.get("Cargo.lock");
  if (cargoLockEntry !== undefined) {
    nextFiles.set("Cargo.lock", {
      ...cargoLockEntry,
      content: encoder.encode(
        rewriteCargoLock(decoder.decode(cargoLockEntry.content), crateName),
      ),
    });
  }

  return nextFiles;
}

/** Builds Rust devcontainer, VS Code, and Dependabot metadata from `rust-toolchain.toml`. */
export function rustBinEnvironment(
  context: WorkspaceEnvironmentContext,
): WorkspaceEnvironment {
  const { instance, source } = context;
  const parsed = parseToml(
    source.readPackageText(
      instance.referencePackage.sourceDir,
      "rust-toolchain.toml",
    ),
  ) as {
    readonly toolchain?: Readonly<Record<string, unknown>>;
  };
  const channel = parsed.toolchain?.channel;
  if (typeof channel !== "string" || channel.trim().length === 0) {
    throw new Error(
      "rust-bin rust-toolchain.toml must declare toolchain.channel",
    );
  }

  return {
    devcontainer: {
      layers: [
        {
          id: "rust-toolchain",
          dockerfileSourcePath: "resources/devcontainer/rust.Dockerfile",
        },
      ],
      buildArgs: {
        RUST_TOOLCHAIN: channel,
      },
      mounts: [
        {
          type: "volume",
          source: "${devcontainerId}-cargo-registry",
          target: "/usr/local/cargo/registry",
        },
        {
          type: "volume",
          source: "${devcontainerId}-cargo-git",
          target: "/usr/local/cargo/git",
        },
      ],
      containerEnv: {
        RUST_BACKTRACE: "1",
      },
    },
    vscode: {
      extensions: ["rust-lang.rust-analyzer", "tamasfe.even-better-toml"],
      settings: {
        "rust-analyzer.cargo.features": "all",
        "rust-analyzer.check.command": "clippy",
        "rust-analyzer.linkedProjects": [`${instance.path}/Cargo.toml`],
        "rust-analyzer.procMacro.enable": true,
      },
    },
    dependabot: {
      updates: [
        {
          packageEcosystem: "cargo",
          directory: `/${instance.path}`,
          interval: "weekly",
        },
        {
          packageEcosystem: "rust-toolchain",
          directory: `/${instance.path}`,
          interval: "weekly",
        },
      ],
    },
  };
}
