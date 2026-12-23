import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgDir = resolve(__dirname, "../..");
const distDts = join(pkgDir, "dist", "index.d.ts");

describe("@trustgraph/client bundled declarations", () => {
  it("resolves exports under TypeScript moduleResolution nodenext without relative imports", () => {
    if (!existsSync(distDts)) {
      execFileSync("npm", ["run", "build"], { cwd: pkgDir, stdio: "pipe" });
    }

    const dtsContent = readFileSync(distDts, "utf8");
    expect(dtsContent).not.toMatch(/from\s+["']\.\.?\//);
    expect(existsSync(join(pkgDir, "dist", "types"))).toBe(false);

    const tempDir = mkdtempSync(join(tmpdir(), "tg-client-nodenext-"));
    try {
      const linkParent = join(tempDir, "node_modules", "@trustgraph");
      mkdirSync(linkParent, { recursive: true });
      symlinkSync(pkgDir, join(linkParent, "client"), "junction");

      writeFileSync(
        join(tempDir, "package.json"),
        JSON.stringify({ name: "nodenext-consumer", private: true, type: "module" }),
      );
      writeFileSync(
        join(tempDir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            module: "nodenext",
            moduleResolution: "nodenext",
            strict: true,
            noEmit: true,
            skipLibCheck: false,
            types: [],
          },
          files: ["consumer.mts"],
        }),
      );
      writeFileSync(
        join(tempDir, "consumer.mts"),
        'import { createTrustGraphSocket, type Triple } from "@trustgraph/client";\nexport { createTrustGraphSocket, type Triple };\n',
      );

      const tscBin = resolve(pkgDir, "../../node_modules/.bin/tsc");
      const tsc = existsSync(tscBin) ? tscBin : "tsc";
      execFileSync(tsc, ["-p", join(tempDir, "tsconfig.json")], {
        cwd: tempDir,
        stdio: "pipe",
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
