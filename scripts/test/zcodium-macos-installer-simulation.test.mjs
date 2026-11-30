import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import test from "node:test";
import { macInstallerName, swiftDiagnostic, verifyMacInstallerImage } from "../zcodium/macos-installer.mjs";

test("Swift diagnostic preserves the compiler error, not the runner path or source excerpt", () => {
  const stderr = [
    "/Users/runner/work/private checkout/macos-installer.swift:174:15: error: cannot find 'fixture' in scope",
    '    let token = "synthetic-secret-in-source-excerpt"',
    "xcrun: error: invalid SDK /Applications/Xcode.app/Contents/Developer",
    "note: see https://example.test/internal?credential=synthetic-secret",
    "fatal error: failed to open '/Users/runner/private profile/test'",
  ].join("\n");
  assert.equal(swiftDiagnostic(stderr), [
    "macos-installer.swift:174:15: error: cannot find 'fixture' in scope",
    "error: invalid SDK <path>",
    "note: see <path>",
    "fatal error: failed to open '<path>'",
  ].join("\n"));
  assert.equal(swiftDiagnostic(), "");
  assert.equal(swiftDiagnostic(Array(20).fill("error: " + "x".repeat(300)).join("\n")).split("\n").length, 8);
});

const workspace = resolve(import.meta.dirname, "../..");
const keyFiles = [
  "Contents/Info.plist",
  "Contents/MacOS/ZCodium",
  "Contents/Resources/app.asar",
  "Contents/Frameworks/Electron Framework.framework/Electron Framework",
];

async function simulation(t, options = {}) {
  const scratch = join(workspace, ".tmp");
  await mkdir(scratch, { recursive: true });
  assert.equal(await realpath(scratch), scratch);
  const dir = await mkdtemp(join(scratch, "mac-dmg-sim-"));
  t.after(async () => {
    assert.equal(await realpath(dir), dir);
    assert.equal(dirname(dir), scratch);
    await rm(dir, { recursive: true });
  });
  const original = join(dir, "ZCodium.app");
  const dmg = join(dir, "test.dmg");
  const id = "dev.zcodium.app";
  const metadata = { CFBundleIdentifier: id, CFBundleShortVersionString: "4.1.3" };
  const archive = "synthetic archive contents";
  const hash = createHash("sha256").update(archive).digest("hex");
  let mounted = false;
  let detached = false;
  let mountPath;
  const filesInVolume = [];

  async function put(file, content) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
  }

  async function app(path, values) {
    for (const relative of keyFiles) {
      const value = relative.endsWith("Info.plist") ? JSON.stringify(values) : relative;
      await put(join(path, relative), value);
    }
  }
  await app(original, metadata);
  await put(dmg, "simulated");

  async function run(program, args) {
    const tool = basename(program);
    switch (tool) {
      case "hdiutil":
        if (args[0] === "attach") {
          assert(args.includes("-readonly"));
          mountPath = args[args.indexOf("-mountpoint") + 1];
          assert(mountPath.startsWith(dir));
          const marker = join(mountPath, "mounted-volume-marker");
          mounted = true;
          if (options.attachFails || options.extra) {
            await put(marker, "read-only fixture");
            filesInVolume.push(marker);
            if (options.attachFails) throw new Error("simulated partial attach failure");
          }
          const installer = join(mountPath, macInstallerName);
          const installerFiles = [
            ["Contents/Resources/ZCodium-payload.zip", options.tamper ? "modified" : archive],
            ["Contents/MacOS/install-zcodium", "synthetic executable"],
            [
              "Contents/Info.plist",
              JSON.stringify({
                ZCodiumPayloadIdentifier: options.wrongIdentifier ? "dev.fixture.other" : id,
                ZCodiumPayloadSHA256: hash,
                CFBundleShortVersionString: options.wrongVersion ? "4.1.2" : "4.1.3",
              }),
            ],
          ];
          for (const [relative, value] of installerFiles) {
            const file = join(installer, relative);
            await put(file, value);
            filesInVolume.push(file);
          }
          return "";
        }
        assert.deepEqual(args, ["detach", mountPath]);
        if (options.detachFails) throw new Error("simulated detach failure");
        for (const file of filesInVolume) await unlink(file);
        if (!options.attachFails) {
          for (const relative of ["Contents/Resources", "Contents/MacOS", "Contents", ""]) {
            await rmdir(join(mountPath, macInstallerName, relative));
          }
        }
        mounted = false;
        detached = true;
        return "";
      case "codesign":
        await access(args.at(-1));
        if (options.badSignature && basename(args.at(-1)) === "ZCodium.app") {
          throw new Error("simulated payload signature verification failed");
        }
        return "";
      case "lipo":
        await access(args[1]);
        return options.wrongArch ? "x86_64" : "arm64";
      case "ditto": {
        assert.equal(await readFile(args[2], "utf8"), archive);
        const destination = join(args[3], "ZCodium.app");
        await app(destination, metadata);
        if (options.badPayload) await put(join(destination, keyFiles[2]), "different build");
        return "";
      }
      case "plutil":
        return JSON.parse(await readFile(args.at(-1), "utf8"))[args[1]];
      default:
        throw new Error(`unexpected tool: ${tool}`);
    }
  }
  return {
    verify: () =>
      verifyMacInstallerImage(
        { dmg, original },
        { run, isMounted: async () => mounted && !options.mountProbeMiss },
      ),
    state: () => ({ mounted, detached }),
    hasMount: async () =>
      Boolean(mountPath && (await readdir(dirname(mountPath))).includes(basename(mountPath))),
    mountMarker: async () => readFile(join(mountPath, "mounted-volume-marker"), "utf8"),
    hasArchive: async () =>
      readFile(join(mountPath, macInstallerName, "Contents/Resources/ZCodium-payload.zip"), "utf8"),
  };
}

test("macOS simulated image verifies its embedded payload and detaches", async (t) => {
  const fixture = await simulation(t);
  await fixture.verify();
  assert.deepEqual(fixture.state(), { mounted: false, detached: true });
  assert.equal(await fixture.hasMount().catch(() => false), false);
});

for (const [options, error] of [
  [{ extra: true }, /unexpected DMG entry/],
  [{ tamper: true }, /archive verification failed/],
  [{ wrongArch: true }, /not arm64/],
  [{ badPayload: true }, /payload differs from this build/],
  [{ wrongVersion: true }, /metadata differs from payload/],
  [{ wrongIdentifier: true }, /metadata differs from payload/],
  [{ badSignature: true }, /payload signature verification failed/],
]) {
  test(`macOS rejects ${Object.keys(options)[0]} and detaches the image`, async (t) => {
    const fixture = await simulation(t, options);
    await assert.rejects(fixture.verify(), error);
    assert.deepEqual(fixture.state(), { mounted: false, detached: true });
  });
}

test("macOS detaches even when attach returns an error after mounting", async (t) => {
  const fixture = await simulation(t, { attachFails: true });
  await assert.rejects(fixture.verify(), /partial attach failure/);
  assert.deepEqual(fixture.state(), { mounted: false, detached: true });
});

test("macOS does not remove contents if detaching fails", async (t) => {
  const fixture = await simulation(t, { detachFails: true });
  await assert.rejects(fixture.verify(), /detach failure/);
  assert.deepEqual(fixture.state(), { mounted: true, detached: false });
  assert.equal(await fixture.hasArchive(), "synthetic archive contents");
});

test("macOS refuses recursive cleanup even if mount detection misses a nonempty directory", async (t) => {
  const fixture = await simulation(t, { attachFails: true, mountProbeMiss: true });
  await assert.rejects(fixture.verify(), (error) => {
    assert(error instanceof AggregateError);
    assert.match(error.errors[0].message, /partial attach failure/);
    assert.match(error.errors[1].message, /mount point could not be removed safely/);
    return true;
  });
  assert.deepEqual(fixture.state(), { mounted: true, detached: false });
  assert.equal(await fixture.mountMarker(), "read-only fixture");
});
